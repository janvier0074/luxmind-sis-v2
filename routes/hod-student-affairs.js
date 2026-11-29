const express = require('express');

module.exports = ({ pool, requireRole }) => {
  const router = express.Router();

  function departmentId(req) {
    return Number(
      req.session?.user?.department_id ??
      req.session?.department_id ??
      req.session?.user?.departmentId ??
      req.session?.departmentId
    );
  }

  function actorId(req) {
    return Number(req.session?.user?.id ?? req.session?.userId);
  }

  async function ensureCasesTable() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hod_student_affairs_cases (
        id BIGSERIAL PRIMARY KEY,
        department_id INTEGER NOT NULL,
        student_id INTEGER NOT NULL,
        case_type VARCHAR(60) NOT NULL,
        subject VARCHAR(180) NOT NULL,
        details TEXT NOT NULL,
        priority VARCHAR(20) NOT NULL DEFAULT 'normal',
        status VARCHAR(30) NOT NULL DEFAULT 'open',
        created_by INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
  }

  router.get('/students', requireRole('department_head'), async (req, res) => {
    try {
      const deptId = departmentId(req);
      if (!Number.isInteger(deptId) || deptId < 1) {
        return res.status(403).send('Your department is not assigned to this account.');
      }

      await ensureCasesTable();

      const search = String(req.query.q || '').trim();
      const semester = String(req.query.semester || '').trim();
      const status = String(req.query.status || '').trim();

      const studentsResult = await pool.query(`
        SELECT
          u.id AS student_id,
          u.full_name,
          u.username,
          u.email,
          u.is_active,
          sp.admission_number,
          sp.class_level,
          sp.current_semester,
          sp.status AS student_status,
          sp.advisor_id,
          sp.is_international,
          COALESCE(att.present_count, 0)::int AS present_count,
          COALESCE(att.absent_count, 0)::int AS absent_count,
          COALESCE(att.late_count, 0)::int AS late_count,
          COALESCE(att.total_days, 0)::int AS attendance_days,
          att.attendance_pct,
          gr.average_grade_points,
          gr.published_grade_count
        FROM student_profiles sp
        JOIN users u ON u.id = sp.user_id
        LEFT JOIN v_attendance_summary att ON att.student_id = u.id
        LEFT JOIN (
          SELECT student_id,
                 ROUND(AVG(gpa_points)::numeric, 2) AS average_grade_points,
                 COUNT(*)::int AS published_grade_count
          FROM grades
          WHERE is_published = TRUE
          GROUP BY student_id
        ) gr ON gr.student_id = u.id
        WHERE sp.department_id = $1
          AND (
            $2 = ''
            OR u.full_name ILIKE '%' || $2 || '%'
            OR u.username ILIKE '%' || $2 || '%'
            OR u.email ILIKE '%' || $2 || '%'
            OR COALESCE(sp.admission_number, '') ILIKE '%' || $2 || '%'
          )
          AND ($3 = '' OR sp.current_semester::text = $3)
          AND ($4 = '' OR COALESCE(sp.status, '') = $4)
        ORDER BY u.full_name ASC
      `, [deptId, search, semester, status]);

      const studentIds = studentsResult.rows.map(s => s.student_id);

      let registrations = [];
      let withdrawals = [];
      let cases = [];

      if (studentIds.length) {
        const [registrationResult, withdrawalResult, caseResult] = await Promise.all([
          pool.query(`
            SELECT student_id,
                   COUNT(*) FILTER (
                     WHERE LOWER(COALESCE(registration_status, '')) NOT IN
                       ('withdrawn', 'cancelled', 'rejected')
                   )::int AS active_courses,
                   COUNT(*) FILTER (
                     WHERE LOWER(COALESCE(registration_status, '')) IN
                       ('failed', 'repeat', 'repeated')
                   )::int AS repeat_or_failed
            FROM student_department_courses
            WHERE department_id = $1 AND student_id = ANY($2::int[])
            GROUP BY student_id
          `, [deptId, studentIds]),
          pool.query(`
            SELECT cw.id, cw.student_id, cw.reason, cw.status,
                   cw.requested_at, cw.hod_decision,
                   u.full_name, u.username,
                   c.code AS course_code, c.title AS course_title
            FROM course_withdrawals cw
            JOIN users u ON u.id = cw.student_id
            LEFT JOIN courses c ON c.id = cw.course_id
            WHERE cw.student_id = ANY($1::int[])
            ORDER BY cw.requested_at DESC
            LIMIT 30
          `, [studentIds]),
          pool.query(`
            SELECT ca.id, ca.student_id, ca.case_type, ca.subject,
                   ca.details, ca.priority, ca.status, ca.created_at,
                   u.full_name, u.username
            FROM hod_student_affairs_cases ca
            JOIN users u ON u.id = ca.student_id
            WHERE ca.department_id = $1
            ORDER BY ca.created_at DESC
            LIMIT 30
          `, [deptId])
        ]);

        registrations = registrationResult.rows;
        withdrawals = withdrawalResult.rows;
        cases = caseResult.rows;
      }

      const registrationMap = new Map(registrations.map(r => [r.student_id, r]));
      const students = studentsResult.rows.map(s => ({
        ...s,
        active_courses: registrationMap.get(s.student_id)?.active_courses || 0,
        repeat_or_failed: registrationMap.get(s.student_id)?.repeat_or_failed || 0
      }));

      const summary = {
        total: students.length,
        active: students.filter(s =>
          s.is_active === 1 && !['inactive', 'withdrawn', 'graduated'].includes(
            String(s.student_status || '').toLowerCase()
          )
        ).length,
        international: students.filter(s => s.is_international).length,
        attendanceConcern: students.filter(s =>
          s.attendance_pct !== null && Number(s.attendance_pct) < 75
        ).length,
        academicConcern: students.filter(s =>
          Number(s.repeat_or_failed) > 0
        ).length
      };

      return res.render('hod-workspaces/student-affairs', {
        students,
        withdrawals,
        cases,
        summary,
        filters: { q: search, semester, status },
        departmentId: deptId,
        csrfToken: req.csrfToken ? req.csrfToken() : null
      });
    } catch (error) {
      console.error('HOD Student Affairs error:', error);
      return res.status(500).send('Unable to load Student Affairs. Check the server logs.');
    }
  });

  router.post('/students/cases', requireRole('department_head'), async (req, res) => {
    try {
      const deptId = departmentId(req);
      const userId = actorId(req);
      const studentId = Number(req.body.student_id);
      const caseType = String(req.body.case_type || '').trim();
      const subject = String(req.body.subject || '').trim();
      const details = String(req.body.details || '').trim();
      const priority = String(req.body.priority || 'normal').trim().toLowerCase();

      if (!Number.isInteger(deptId) || deptId < 1 ||
          !Number.isInteger(userId) || userId < 1) {
        return res.status(403).send('Department or account context is missing.');
      }

      if (!Number.isInteger(studentId) || studentId < 1 ||
          !caseType || !subject || !details) {
        return res.status(400).send('Complete all required case fields.');
      }

      if (!['academic', 'attendance', 'wellbeing', 'conduct', 'financial', 'other'].includes(caseType)) {
        return res.status(400).send('Invalid case category.');
      }

      if (!['low', 'normal', 'high', 'urgent'].includes(priority)) {
        return res.status(400).send('Invalid priority.');
      }

      const student = await pool.query(`
        SELECT sp.user_id
        FROM student_profiles sp
        WHERE sp.user_id = $1 AND sp.department_id = $2
        LIMIT 1
      `, [studentId, deptId]);

      if (!student.rowCount) {
        return res.status(404).send('That student is not in your department.');
      }

      await ensureCasesTable();

      await pool.query(`
        INSERT INTO hod_student_affairs_cases
          (department_id, student_id, case_type, subject, details,
           priority, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `, [deptId, studentId, caseType, subject, details, priority, userId]);

      return res.redirect('/sis/department-head/management/students?case=created');
    } catch (error) {
      console.error('HOD Student Affairs case creation error:', error);
      return res.status(500).send('Unable to record the student case.');
    }
  });

  return router;
};
