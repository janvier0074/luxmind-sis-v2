const express = require('express');

module.exports = function createHodManagementRouter({ pool }) {
  const router = express.Router();

  const modules = {
    overview: {
      title: 'Department Overview',
      table: 'hod_ws_overview',
      fields: [
        ['programme', 'Programme / Department Area'],
        ['academic_year', 'Academic Year'],
        ['performance', 'Performance Summary']
      ]
    },
    academic: {
      title: 'Academic Administration',
      table: 'hod_ws_academic',
      fields: [
        ['course_code', 'Course Code'],
        ['coordinator', 'Course Coordinator'],
        ['academic_period', 'Academic Period'],
        ['action_required', 'Required Academic Action']
      ]
    },
    staff: {
      title: 'Staff Management',
      table: 'hod_ws_staff',
      fields: [
        ['staff_name', 'Staff Member'],
        ['responsibility', 'Assigned Responsibility'],
        ['workload', 'Workload / Hours'],
        ['review_date', 'Review Date']
      ]
    },
    students: {
      title: 'Student Affairs & Support',
      table: 'hod_ws_students',
      fields: [
        ['student_reference', 'Student ID / Reference'],
        ['case_type', 'Case Type'],
        ['assigned_adviser', 'Assigned Adviser'],
        ['follow_up_date', 'Follow-up Date']
      ]
    },
    meetings: {
      title: 'Meetings & Committees',
      table: 'hod_ws_meetings',
      fields: [
        ['meeting_date', 'Meeting Date'],
        ['committee', 'Committee'],
        ['participants', 'Participants'],
        ['resolution', 'Agenda / Resolution']
      ]
    },
    decisions: {
      title: 'Decisions & Approvals',
      table: 'hod_ws_decisions',
      fields: [
        ['request_type', 'Request Type'],
        ['requested_by', 'Requested By'],
        ['decision', 'HOD Decision / Recommendation'],
        ['forward_to', 'Forward To']
      ]
    },
    resources: {
      title: 'Budget & Resources',
      table: 'hod_ws_resources',
      fields: [
        ['resource_type', 'Resource / Budget Type'],
        ['amount', 'Estimated Amount'],
        ['justification', 'Justification'],
        ['forward_to', 'Responsible Office']
      ]
    },
    reports: {
      title: 'Reports & Performance',
      table: 'hod_ws_reports',
      fields: [
        ['report_type', 'Report Type'],
        ['reporting_period', 'Reporting Period'],
        ['prepared_by', 'Prepared By'],
        ['findings', 'Findings / Recommendations']
      ]
    },
    directives: {
      title: 'Directives & Communication',
      table: 'hod_ws_directives',
      fields: [
        ['directive_source', 'Directive Source'],
        ['recipient', 'Recipient / Staff Group'],
        ['instruction', 'Instruction'],
        ['acknowledgement', 'Acknowledgement Required']
      ]
    },
    compliance: {
      title: 'Quality Assurance & Accreditation',
      table: 'hod_ws_compliance',
      fields: [
        ['standard', 'Standard / Requirement'],
        ['evidence', 'Evidence Required'],
        ['corrective_action', 'Corrective Action'],
        ['review_date', 'Review Deadline']
      ]
    },
    research: {
      title: 'Research & Innovation',
      table: 'hod_ws_research',
      fields: [
        ['project_title', 'Project Title'],
        ['lead_researcher', 'Lead Researcher'],
        ['collaborators', 'Collaborators'],
        ['research_status', 'Research Status']
      ]
    },
    escalations: {
      title: "Dean's Office & Escalations",
      table: 'hod_ws_escalations',
      fields: [
        ['matter_type', 'Matter Type'],
        ['urgency', 'Urgency'],
        ['recommendation', 'HOD Recommendation'],
        ['supporting_information', 'Supporting Information']
      ]
    }
  };

  const validStatuses = [
    'open', 'in_progress', 'submitted',
    'approved', 'rejected', 'returned', 'closed'
  ];

  function context(req) {
    const user = req.session.user || {};
    return {
      departmentId: user.department_id || user.departmentId,
      userId: user.id || user.user_id || user.userId
    };
  }

  function authorized(req, res, next) {
    const user = req.session.user || {};
    if (user.role !== 'department_head') {
      return res.status(403).send('Department Head access required.');
    }
    const c = context(req);
    if (!c.departmentId || !c.userId) {
      return res.status(403).send('Your department assignment is missing. Sign in again or contact the administrator.');
    }
    next();
  }

  async function ensureTables() {
    for (const module of Object.values(modules)) {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS ${module.table} (
          id BIGSERIAL PRIMARY KEY,
          department_id TEXT NOT NULL,
          title VARCHAR(200) NOT NULL,
          details TEXT,
          status VARCHAR(30) NOT NULL DEFAULT 'open',
          due_date DATE,
          created_by TEXT NOT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          metadata JSONB NOT NULL DEFAULT '{}'::jsonb
        )
      `);
    }
  }

  router.get('/', authorized, async (req, res) => {
    try {
      await ensureTables();
      const c = context(req);
      const summaries = {};

      for (const [key, module] of Object.entries(modules)) {
        const result = await pool.query(
          `SELECT COUNT(*)::int AS total,
                  COUNT(*) FILTER (WHERE status IN ('open','in_progress','submitted'))::int AS pending
           FROM ${module.table} WHERE department_id = $1`,
          [String(c.departmentId)]
        );
        summaries[key] = result.rows[0];
      }

      return res.render('hod-workspaces/index', {
        modules, summaries,
        departmentName: req.session.user.department_name ||
          req.session.user.departmentName || 'My Department'
      });
    } catch (error) {
      console.error('HOD workspace overview:', error);
      return res.status(500).send('Unable to load HOD workspaces.');
    }
  });

  for (const [key, module] of Object.entries(modules)) {
    router.get(`/${key}`, authorized, async (req, res) => {
      try {
        await ensureTables();
        const c = context(req);
        const result = await pool.query(
          `SELECT * FROM ${module.table}
           WHERE department_id = $1 ORDER BY created_at DESC`,
          [String(c.departmentId)]
        );

        res.render('hod-workspaces/workspace', {
          moduleKey: key,
          module,
          records: result.rows,
          statuses: validStatuses
        });
      } catch (error) {
        console.error(`HOD ${key} GET:`, error);
        res.status(500).send('Unable to load this workspace.');
      }
    });

    router.post(`/${key}`, authorized, async (req, res) => {
      try {
        await ensureTables();
        const c = context(req);
        const title = String(req.body.title || '').trim();
        const details = String(req.body.details || '').trim();
        const dueDate = String(req.body.due_date || '').trim();
        const metadata = {};

        for (const [field] of module.fields) {
          metadata[field] = String(req.body[field] || '').trim();
        }

        if (!title || title.length > 200) {
          return res.status(400).send('A title is required (maximum 200 characters).');
        }

        const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(dueDate) ? dueDate : null;

        await pool.query(
          `INSERT INTO ${module.table}
           (department_id, title, details, due_date, created_by, metadata)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
          [
            String(c.departmentId), title, details || null,
            safeDate, String(c.userId), JSON.stringify(metadata)
          ]
        );

        req.flash('success', 'Workspace record created successfully.');
        res.redirect(`/sis/department-head/management/${key}`);
      } catch (error) {
        console.error(`HOD ${key} POST:`, error);
        res.status(500).send('Unable to save this workspace record.');
      }
    });

    router.post(`/${key}/:id/status`, authorized, async (req, res) => {
      try {
        const c = context(req);
        const id = Number(req.params.id);
        const status = String(req.body.status || '');

        if (!Number.isSafeInteger(id) || id < 1 || !validStatuses.includes(status)) {
          return res.status(400).send('Invalid record or status.');
        }

        // HOD records a recommendation or departmental progress.
        // Final decisions belonging to other offices remain outside this workspace.
        if (['approved', 'rejected'].includes(status) && key !== 'decisions') {
          return res.status(400).send('This status is not available for this workspace.');
        }

        if (key === 'decisions' && ['approved', 'rejected'].includes(status)) {
          return res.status(403).send('Use the authorised decision workflow for matters requiring final approval.');
        }

        const result = await pool.query(
          `UPDATE ${module.table}
           SET status = $1, updated_at = CURRENT_TIMESTAMP
           WHERE id = $2 AND department_id = $3
           RETURNING id`,
          [status, id, String(c.departmentId)]
        );

        if (!result.rowCount) return res.status(404).send('Record not found.');
        res.redirect(`/sis/department-head/management/${key}`);
      } catch (error) {
        console.error(`HOD ${key} status update:`, error);
        res.status(500).send('Unable to update the record.');
      }
    });
  }

  return router;
};
