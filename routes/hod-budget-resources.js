const express = require('express');

module.exports = ({ pool, requireRole }) => {
  const router = express.Router();

  router.use(requireRole('department_head'));

  async function setup() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hod_budget_plans (
        id SERIAL PRIMARY KEY,
        department_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        financial_year TEXT NOT NULL,
        proposed_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
        justification TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft',
        created_by INTEGER,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS hod_resource_requests (
        id SERIAL PRIMARY KEY,
        department_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        category TEXT NOT NULL,
        description TEXT NOT NULL,
        quantity INTEGER NOT NULL DEFAULT 1,
        estimated_cost NUMERIC(14,2) NOT NULL DEFAULT 0,
        priority TEXT NOT NULL DEFAULT 'normal',
        status TEXT NOT NULL DEFAULT 'submitted',
        recommendation TEXT,
        created_by INTEGER,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS hod_budget_audit (
        id SERIAL PRIMARY KEY,
        department_id INTEGER NOT NULL,
        actor_id INTEGER,
        action TEXT NOT NULL,
        record_type TEXT NOT NULL,
        record_id INTEGER,
        details TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);
  }

  function departmentId(req) {
    return Number(
      req.session?.user?.department_id ||
      req.session?.user?.departmentId ||
      0
    );
  }

  function actorId(req) {
    return Number(req.session?.user?.id || 0);
  }

  router.get('/', async (req, res) => {
    try {
      const dept = departmentId(req);
      if (!dept) return res.status(403).send('Your account is not assigned to a department.');

      await setup();

      const [department, plans, requests, audit] = await Promise.all([
        pool.query('SELECT name, code FROM departments WHERE id = $1', [dept]),
        pool.query('SELECT * FROM hod_budget_plans WHERE department_id = $1 ORDER BY created_at DESC', [dept]),
        pool.query('SELECT * FROM hod_resource_requests WHERE department_id = $1 ORDER BY created_at DESC', [dept]),
        pool.query('SELECT * FROM hod_budget_audit WHERE department_id = $1 ORDER BY created_at DESC LIMIT 20', [dept])
      ]);

      res.render('hod-workspaces/budget-resources', {
        department: department.rows[0] || { name: 'My Department', code: '' },
        plans: plans.rows,
        requests: requests.rows,
        audit: audit.rows,
        csrfToken: typeof req.csrfToken === 'function' ? req.csrfToken() : null
      });
    } catch (error) {
      console.error('HOD Budget workspace:', error);
      res.status(500).send('Unable to load Budget & Resources workspace.');
    }
  });

  router.post('/plans', async (req, res) => {
    try {
      const dept = departmentId(req);
      if (!dept) return res.sendStatus(403);

      await setup();

      const { title, financial_year, proposed_amount, justification } = req.body;
      const amount = Number(proposed_amount);

      if (!title?.trim() || !financial_year?.trim() ||
          !justification?.trim() || !Number.isFinite(amount) || amount <= 0) {
        return res.status(400).send('Complete all budget proposal fields with a valid amount.');
      }

      const result = await pool.query(`
        INSERT INTO hod_budget_plans
        (department_id, title, financial_year, proposed_amount, justification, created_by)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING id
      `, [dept, title.trim(), financial_year.trim(), amount, justification.trim(), actorId(req)]);

      await pool.query(`
        INSERT INTO hod_budget_audit
        (department_id, actor_id, action, record_type, record_id, details)
        VALUES ($1,$2,'created','budget_plan',$3,$4)
      `, [dept, actorId(req), result.rows[0].id, title.trim()]);

      res.redirect('/sis/department-head/management/budget?created=plan');
    } catch (error) {
      console.error('HOD budget plan:', error);
      res.status(500).send('Could not save budget proposal.');
    }
  });

  router.post('/requests', async (req, res) => {
    try {
      const dept = departmentId(req);
      if (!dept) return res.sendStatus(403);

      await setup();

      const {
        title, category, description, quantity,
        estimated_cost, priority
      } = req.body;

      const qty = Number(quantity);
      const cost = Number(estimated_cost);

      if (!title?.trim() || !category?.trim() || !description?.trim() ||
          !Number.isInteger(qty) || qty < 1 ||
          !Number.isFinite(cost) || cost < 0 ||
          !['low','normal','high','urgent'].includes(priority)) {
        return res.status(400).send('Please provide valid resource request details.');
      }

      const result = await pool.query(`
        INSERT INTO hod_resource_requests
        (department_id, title, category, description, quantity,
         estimated_cost, priority, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id
      `, [
        dept, title.trim(), category.trim(), description.trim(),
        qty, cost, priority, actorId(req)
      ]);

      await pool.query(`
        INSERT INTO hod_budget_audit
        (department_id, actor_id, action, record_type, record_id, details)
        VALUES ($1,$2,'submitted','resource_request',$3,$4)
      `, [dept, actorId(req), result.rows[0].id, title.trim()]);

      res.redirect('/sis/department-head/management/budget?created=request');
    } catch (error) {
      console.error('HOD resource request:', error);
      res.status(500).send('Could not submit resource request.');
    }
  });

  router.post('/requests/:id/recommend', async (req, res) => {
    try {
      const dept = departmentId(req);
      if (!dept) return res.sendStatus(403);

      await setup();

      const decision = req.body.decision;
      const note = String(req.body.recommendation || '').trim();

      if (!['recommended','returned'].includes(decision) || !note) {
        return res.status(400).send('Select a valid recommendation and provide a note.');
      }

      const result = await pool.query(`
        UPDATE hod_resource_requests
        SET status = $1, recommendation = $2
        WHERE id = $3 AND department_id = $4
        RETURNING id, title
      `, [decision, note, req.params.id, dept]);

      if (!result.rowCount) return res.sendStatus(404);

      await pool.query(`
        INSERT INTO hod_budget_audit
        (department_id, actor_id, action, record_type, record_id, details)
        VALUES ($1,$2,$3,'resource_request',$4,$5)
      `, [dept, actorId(req), decision, result.rows[0].id, note]);

      res.redirect('/sis/department-head/management/budget');
    } catch (error) {
      console.error('HOD resource recommendation:', error);
      res.status(500).send('Could not record recommendation.');
    }
  });

  return router;
};
