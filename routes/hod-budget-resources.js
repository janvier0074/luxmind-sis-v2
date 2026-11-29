const express = require('express');

module.exports = ({ pool, requireRole }) => {
  const router = express.Router();

  const deptOf = req => Number(
    req.session?.user?.department_id ??
    req.session?.department_id ??
    req.session?.user?.departmentId ??
    req.session?.departmentId
  );

  const actorOf = req => Number(req.session?.user?.id ?? req.session?.userId);

  async function ensureTables() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hod_budget_plans (
        id BIGSERIAL PRIMARY KEY,
        department_id INTEGER NOT NULL,
        title VARCHAR(180) NOT NULL,
        financial_year VARCHAR(20) NOT NULL,
        period VARCHAR(30) NOT NULL DEFAULT 'annual',
        proposed_amount NUMERIC(14,2) NOT NULL CHECK (proposed_amount >= 0),
        justification TEXT NOT NULL,
        status VARCHAR(30) NOT NULL DEFAULT 'draft',
        hod_recommendation TEXT,
        created_by INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS hod_resource_requests (
        id BIGSERIAL PRIMARY KEY,
        department_id INTEGER NOT NULL,
        request_type VARCHAR(40) NOT NULL,
        title VARCHAR(180) NOT NULL,
        description TEXT NOT NULL,
        quantity NUMERIC(12,2) NOT NULL DEFAULT 1 CHECK (quantity > 0),
        estimated_cost NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (estimated_cost >= 0),
        priority VARCHAR(20) NOT NULL DEFAULT 'normal',
        needed_by DATE,
        supplier_reference TEXT,
        status VARCHAR(30) NOT NULL DEFAULT 'submitted',
        hod_recommendation TEXT,
        created_by INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS hod_department_assets (
        id BIGSERIAL PRIMARY KEY,
        department_id INTEGER NOT NULL,
        asset_name VARCHAR(180) NOT NULL,
        asset_tag VARCHAR(100),
        category VARCHAR(60) NOT NULL,
        location VARCHAR(180),
        assigned_to VARCHAR(180),
        condition_status VARCHAR(30) NOT NULL DEFAULT 'good',
        acquired_on DATE,
        notes TEXT,
        created_by INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS hod_facility_requests (
        id BIGSERIAL PRIMARY KEY,
        department_id INTEGER NOT NULL,
        facility_name VARCHAR(180) NOT NULL,
        issue_type VARCHAR(50) NOT NULL,
        location VARCHAR(180) NOT NULL,
        description TEXT NOT NULL,
        priority VARCHAR(20) NOT NULL DEFAULT 'normal',
        status VARCHAR(30) NOT NULL DEFAULT 'submitted',
        created_by INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS hod_budget_audit (
        id BIGSERIAL PRIMARY KEY,
        department_id INTEGER NOT NULL,
        actor_id INTEGER NOT NULL,
        action VARCHAR(80) NOT NULL,
        record_type VARCHAR(50) NOT NULL,
        record_id BIGINT NOT NULL,
        details TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  }

  function validContext(req, res) {
    const dept = deptOf(req);
    const actor = actorOf(req);
    if (!Number.isInteger(dept) || dept < 1 || !Number.isInteger(actor) || actor < 1) {
      res.status(403).send('Your department or user account is not assigned correctly.');
      return null;
    }
    return { dept, actor };
  }

  async function audit(dept, actor, action, type, id, details = '') {
    await pool.query(`
      INSERT INTO hod_budget_audit
        (department_id, actor_id, action, record_type, record_id, details)
      VALUES ($1,$2,$3,$4,$5,$6)
    `, [dept, actor, action, type, id, details]);
  }

  router.get('/', requireRole('department_head'), async (req, res) => {
    try {
      const ctx = validContext(req, res);
      if (!ctx) return;
      await ensureTables();

      const [plans, requests, assets, facilities, auditRows, department] = await Promise.all([
        pool.query(`SELECT * FROM hod_budget_plans WHERE department_id=$1 ORDER BY created_at DESC LIMIT 30`, [ctx.dept]),
        pool.query(`SELECT * FROM hod_resource_requests WHERE department_id=$1 ORDER BY created_at DESC LIMIT 50`, [ctx.dept]),
        pool.query(`SELECT * FROM hod_department_assets WHERE department_id=$1 ORDER BY asset_name LIMIT 100`, [ctx.dept]),
        pool.query(`SELECT * FROM hod_facility_requests WHERE department_id=$1 ORDER BY created_at DESC LIMIT 30`, [ctx.dept]),
        pool.query(`SELECT * FROM hod_budget_audit WHERE department_id=$1 ORDER BY created_at DESC LIMIT 25`, [ctx.dept]),
        pool.query(`SELECT name, code FROM departments WHERE id=$1 LIMIT 1`, [ctx.dept])
      ]);

      const totals = {
        plans: plans.rowCount,
        proposed: plans.rows.reduce((n, r) => n + Number(r.proposed_amount || 0), 0),
        requests: requests.rowCount,
        requested: requests.rows.reduce((n, r) => n + Number(r.estimated_cost || 0), 0),
        assets: assets.rowCount,
        facilities: facilities.rowCount,
        pending: requests.rows.filter(r => ['submitted','under_review','recommended'].includes(r.status)).length
      };

      res.render('hod-workspaces/budget-resources', {
        plans: plans.rows,
        requests: requests.rows,
        assets: assets.rows,
        facilities: facilities.rows,
        auditRows: auditRows.rows,
        totals,
        department: department.rows[0] || { name: 'Department', code: '' },
        message: String(req.query.message || ''),
        csrfToken: req.csrfToken ? req.csrfToken() : null
      });
    } catch (error) {
      console.error('HOD Budget & Resources GET:', error);
      res.status(500).send('Unable to load Budget & Resources. Check server logs.');
    }
  });

  router.post('/plans', requireRole('department_head'), async (req, res) => {
    try {
      const ctx = validContext(req, res);
      if (!ctx) return;
      await ensureTables();

      const title = String(req.body.title || '').trim();
      const year = String(req.body.financial_year || '').trim();
      const period = String(req.body.period || 'annual');
      const amount = Number(req.body.proposed_amount);
      const justification = String(req.body.justification || '').trim();

      if (!title || !year || !justification || !Number.isFinite(amount) || amount < 0 ||
          !['annual','semester','project'].includes(period)) {
        return res.status(400).send('Invalid budget proposal. Check all fields and amount.');
      }

      const result = await pool.query(`
        INSERT INTO hod_budget_plans
          (department_id,title,financial_year,period,proposed_amount,justification,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id
      `, [ctx.dept,title,year,period,amount,justification,ctx.actor]);

      await audit(ctx.dept,ctx.actor,'created','budget_plan',result.rows[0].id,title);
      res.redirect('/sis/department-head/management/budget?message=plan_created');
    } catch (error) {
      console.error('HOD budget plan POST:', error);
      res.status(500).send('Unable to submit budget proposal.');
    }
  });

  router.post('/requests', requireRole('department_head'), async (req, res) => {
    try {
      const ctx = validContext(req, res);
      if (!ctx) return;
      await ensureTables();

      const type = String(req.body.request_type || '');
      const title = String(req.body.title || '').trim();
      const description = String(req.body.description || '').trim();
      const quantity = Number(req.body.quantity);
      const cost = Number(req.body.estimated_cost);
      const priority = String(req.body.priority || 'normal');
      const neededBy = String(req.body.needed_by || '').trim() || null;
      const supplier = String(req.body.supplier_reference || '').trim();

      if (!['equipment','software','supplies','research','training','procurement','other'].includes(type) ||
          !title || !description || !Number.isFinite(quantity) || quantity <= 0 ||
          !Number.isFinite(cost) || cost < 0 ||
          !['low','normal','high','urgent'].includes(priority)) {
        return res.status(400).send('Invalid resource request. Check the supplied information.');
      }

      const result = await pool.query(`
        INSERT INTO hod_resource_requests
          (department_id,request_type,title,description,quantity,estimated_cost,
           priority,needed_by,supplier_reference,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id
      `, [ctx.dept,type,title,description,quantity,cost,priority,neededBy,supplier,ctx.actor]);

      await audit(ctx.dept,ctx.actor,'submitted','resource_request',result.rows[0].id,title);
      res.redirect('/sis/department-head/management/budget?message=request_submitted');
    } catch (error) {
      console.error('HOD resource request POST:', error);
      res.status(500).send('Unable to submit resource request.');
    }
  });

  router.post('/assets', requireRole('department_head'), async (req, res) => {
    try {
      const ctx = validContext(req, res);
      if (!ctx) return;
      await ensureTables();

      const name = String(req.body.asset_name || '').trim();
      const tag = String(req.body.asset_tag || '').trim();
      const category = String(req.body.category || '').trim();
      const location = String(req.body.location || '').trim();
      const assigned = String(req.body.assigned_to || '').trim();
      const condition = String(req.body.condition_status || 'good');
      const acquired = String(req.body.acquired_on || '').trim() || null;
      const notes = String(req.body.notes || '').trim();

      if (!name || !category || !['good','fair','needs_repair','damaged','retired'].includes(condition)) {
        return res.status(400).send('Asset name, category and a valid condition are required.');
      }

      const result = await pool.query(`
        INSERT INTO hod_department_assets
          (department_id,asset_name,asset_tag,category,location,assigned_to,
           condition_status,acquired_on,notes,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id
      `, [ctx.dept,name,tag,category,location,assigned,condition,acquired,notes,ctx.actor]);

      await audit(ctx.dept,ctx.actor,'registered','asset',result.rows[0].id,name);
      res.redirect('/sis/department-head/management/budget?message=asset_registered');
    } catch (error) {
      console.error('HOD asset POST:', error);
      res.status(500).send('Unable to register departmental asset.');
    }
  });

  router.post('/facilities', requireRole('department_head'), async (req, res) => {
    try {
      const ctx = validContext(req, res);
      if (!ctx) return;
      await ensureTables();

      const facility = String(req.body.facility_name || '').trim();
      const type = String(req.body.issue_type || '');
      const location = String(req.body.location || '').trim();
      const description = String(req.body.description || '').trim();
      const priority = String(req.body.priority || 'normal');

      if (!facility || !location || !description ||
          !['maintenance','electrical','internet','furniture','cleaning','safety','other'].includes(type) ||
          !['low','normal','high','urgent'].includes(priority)) {
        return res.status(400).send('Complete the facility request with valid values.');
      }

      const result = await pool.query(`
        INSERT INTO hod_facility_requests
          (department_id,facility_name,issue_type,location,description,priority,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id
      `, [ctx.dept,facility,type,location,description,priority,ctx.actor]);

      await audit(ctx.dept,ctx.actor,'submitted','facility_request',result.rows[0].id,facility);
      res.redirect('/sis/department-head/management/budget?message=facility_submitted');
    } catch (error) {
      console.error('HOD facility POST:', error);
      res.status(500).send('Unable to submit facility request.');
    }
  });

  router.post('/requests/:id/recommend', requireRole('department_head'), async (req, res) => {
    try {
      const ctx = validContext(req, res);
      if (!ctx) return;
      await ensureTables();

      const id = Number(req.params.id);
      const decision = String(req.body.decision || '');
      const note = String(req.body.recommendation || '').trim();

      if (!Number.isInteger(id) || id < 1 ||
          !['recommend','return'].includes(decision) || !note) {
        return res.status(400).send('A valid recommendation and explanation are required.');
      }

      const status = decision === 'recommend' ? 'recommended' : 'returned';
      const result = await pool.query(`
        UPDATE hod_resource_requests
        SET status=$1, hod_recommendation=$2, updated_at=NOW()
        WHERE id=$3 AND department_id=$4
        RETURNING id,title
      `, [status,note,id,ctx.dept]);

      if (!result.rowCount) return res.status(404).send('Request not found in your department.');

      await audit(ctx.dept,ctx.actor,decision,'resource_request',id,note);
      res.redirect('/sis/department-head/management/budget?message=recommendation_saved');
    } catch (error) {
      console.error('HOD resource recommendation POST:', error);
      res.status(500).send('Unable to save recommendation.');
    }
  });

  return router;
};
