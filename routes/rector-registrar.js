const express = require('express');

module.exports = ({ pool, requireRole }) => {
  const router = express.Router();

  router.use(requireRole('rector'));

  const sections = [
    'overview',
    'decisions',
    'records',
    'registration',
    'examinations',
    'graduation',
    'certificates',
    'calendar',
    'cases',
    'directives',
    'performance',
    'reports',
    'audit'
  ];

  const titles = {
    overview: 'Executive Overview',
    decisions: 'Pending Decisions',
    records: 'Academic Records Oversight',
    registration: 'Student Registration Monitoring',
    examinations: 'Examinations & Results Oversight',
    graduation: 'Graduation & Degree Decisions',
    certificates: 'Transcripts & Certificates',
    calendar: 'Academic Calendar',
    cases: 'Escalated Academic Cases',
    directives: 'Directives to Registrar',
    performance: 'Performance & KPIs',
    reports: 'Reports & Analytics',
    audit: 'Audit & Compliance'
  };

  async function ensureTables() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS rector_registrar_work_items (
        id BIGSERIAL PRIMARY KEY,
        category VARCHAR(40) NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        requested_action TEXT,
        status VARCHAR(30) NOT NULL DEFAULT 'pending',
        decision_note TEXT,
        submitted_by INTEGER,
        decided_by INTEGER,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        decided_at TIMESTAMPTZ
      );

      CREATE TABLE IF NOT EXISTS rector_registrar_audit (
        id BIGSERIAL PRIMARY KEY,
        item_id BIGINT,
        actor_id INTEGER,
        action VARCHAR(60) NOT NULL,
        details TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
  }

  function actorId(req) {
    return req.session?.user?.id ||
           req.user?.id ||
           null;
  }

  async function tableExists(name) {
    const result = await pool.query(
      `SELECT to_regclass($1) IS NOT NULL AS exists`,
      [`public.${name}`]
    );
    return result.rows[0].exists;
  }

  async function countTable(name) {
    if (!await tableExists(name)) return null;

    const allowed = [
      'student_profiles',
      'enrollments',
      'grades',
      'course_withdrawals',
      'courses',
      'departments'
    ];

    if (!allowed.includes(name)) return null;

    const result = await pool.query(
      `SELECT COUNT(*)::int AS total FROM public.${name}`
    );

    return result.rows[0].total;
  }

  async function loadData(section) {
    const data = {
      section,
      title: titles[section],
      sections,
      titles,
      metrics: {},
      records: [],
      items: [],
      audit: []
    };

    const tables = [
      'student_profiles',
      'enrollments',
      'grades',
      'course_withdrawals',
      'courses',
      'departments'
    ];

    for (const table of tables) {
      data.metrics[table] = await countTable(table);
    }

    const categories = {
      decisions: ['graduation', 'calendar', 'academic_policy', 'exception'],
      graduation: ['graduation'],
      calendar: ['calendar'],
      cases: ['case'],
      directives: ['directive']
    };

    const selectedCategories = categories[section];

    if (section === 'decisions') {
      const result = await pool.query(`
        SELECT * FROM rector_registrar_work_items
        WHERE status = 'pending'
        ORDER BY created_at ASC
      `);
      data.items = result.rows;
    } else if (selectedCategories) {
      const result = await pool.query(`
        SELECT * FROM rector_registrar_work_items
        WHERE category = ANY($1::varchar[])
        ORDER BY created_at DESC
        LIMIT 100
      `, [selectedCategories]);
      data.items = result.rows;
    }

    if (section === 'registration' &&
        await tableExists('student_profiles')) {
      const result = await pool.query(`
        SELECT id, user_id, admission_number, status,
               department_id, current_semester
        FROM student_profiles
        ORDER BY id DESC
        LIMIT 100
      `);
      data.records = result.rows;
    }

    if (section === 'examinations' &&
        await tableExists('grades')) {
      const result = await pool.query(`
        SELECT id, student_id, section_id, midterm_grade,
               final_grade, letter_grade, is_published,
               created_at
        FROM grades
        ORDER BY created_at DESC
        LIMIT 100
      `);
      data.records = result.rows;
    }

    if (section === 'graduation' &&
        await tableExists('student_profiles')) {
      const result = await pool.query(`
        SELECT id, user_id, admission_number, status,
               department_id, current_semester, is_graduated
        FROM student_profiles
        WHERE is_graduated = TRUE
        ORDER BY id DESC
        LIMIT 100
      `);
      data.records = result.rows;
    }

    if (section === 'cases' &&
        await tableExists('course_withdrawals')) {
      const result = await pool.query(`
        SELECT id, student_id, course_id, reason, status,
               requested_at, registrar_decision,
               registrar_comments
        FROM course_withdrawals
        ORDER BY requested_at DESC
        LIMIT 100
      `);
      data.records = result.rows;
    }

    if (section === 'audit') {
      const result = await pool.query(`
        SELECT * FROM rector_registrar_audit
        ORDER BY created_at DESC
        LIMIT 100
      `);
      data.audit = result.rows;
    }

    if (section === 'overview' || section === 'performance' ||
        section === 'reports') {
      const result = await pool.query(`
        SELECT category, status, COUNT(*)::int AS total
        FROM rector_registrar_work_items
        GROUP BY category, status
        ORDER BY category, status
      `);
      data.records = result.rows;
    }

    return data;
  }

  router.get('/', async (req, res, next) => {
    try {
      await ensureTables();

      const section = sections.includes(req.query.section)
        ? req.query.section
        : 'overview';

      const data = await loadData(section);
      res.render('rector-registrar', data);
    } catch (error) {
      next(error);
    }
  });

  router.get('/:section', async (req, res, next) => {
    try {
      await ensureTables();

      if (!sections.includes(req.params.section)) {
        return res.status(404).send('Registrar workspace section not found');
      }

      const data = await loadData(req.params.section);
      res.render('rector-registrar', data);
    } catch (error) {
      next(error);
    }
  });

  router.post('/items', async (req, res, next) => {
    try {
      await ensureTables();

      const allowedCategories = [
        'directive',
        'calendar',
        'graduation',
        'case',
        'academic_policy',
        'exception'
      ];

      const { category, title, description, requested_action } = req.body;

      if (!allowedCategories.includes(category) ||
          !title?.trim() || !description?.trim()) {
        return res.status(400).send('Valid category, title and description are required.');
      }

      const result = await pool.query(`
        INSERT INTO rector_registrar_work_items
          (category, title, description, requested_action, submitted_by)
        VALUES ($1, $2, $3, $4, $5)
        RETURNING id
      `, [
        category,
        title.trim(),
        description.trim(),
        requested_action?.trim() || null,
        actorId(req)
      ]);

      await pool.query(`
        INSERT INTO rector_registrar_audit
          (item_id, actor_id, action, details)
        VALUES ($1, $2, 'created', $3)
      `, [result.rows[0].id, actorId(req), title.trim()]);

      res.redirect(`/sis/rectorate-portal/registrar/${category === 'directive' ? 'directives' : category === 'calendar' ? 'calendar' : category === 'graduation' ? 'graduation' : category === 'case' ? 'cases' : 'decisions'}`);
    } catch (error) {
      next(error);
    }
  });

  router.post('/items/:id/decision', async (req, res, next) => {
    try {
      await ensureTables();

      const { decision, decision_note } = req.body;

      const allowedDecisions = ['approved', 'rejected', 'returned'];

      if (!allowedDecisions.includes(decision) ||
          !decision_note?.trim()) {
        return res.status(400).send('Select a valid decision and provide a reason.');
      }

      const result = await pool.query(`
        UPDATE rector_registrar_work_items
        SET status = $1,
            decision_note = $2,
            decided_by = $3,
            decided_at = NOW(),
            updated_at = NOW()
        WHERE id = $4
          AND status = 'pending'
        RETURNING id, title
      `, [decision, decision_note.trim(), actorId(req), req.params.id]);

      if (!result.rowCount) {
        return res.status(404).send('Pending item not found or already decided.');
      }

      await pool.query(`
        INSERT INTO rector_registrar_audit
          (item_id, actor_id, action, details)
        VALUES ($1, $2, $3, $4)
      `, [
        result.rows[0].id,
        actorId(req),
        decision,
        decision_note.trim()
      ]);

      res.redirect('/sis/rectorate-portal/registrar/decisions');
    } catch (error) {
      next(error);
    }
  });

  return router;
};
