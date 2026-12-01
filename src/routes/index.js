import express from 'express';
import financeRoutes from './financeRoutes.js';
import authRoutes from './authRoutes.js';
import todoRoutes from './todoRoutes.js';
import hrRoutes from './hrRoutes.js';
import missionRoutes from './missionRoutes.js';
import sharesRoutes from './sharesRoutes.js';
import clientRoutes from './clientRoutes.js';
import contractRoutes from './contractRoutes.js';
import assemblyRoutes from './assemblyRoutes.js';
import associateRoutes from './associateRoutes.js';
import accountingRoutes from './accountingRoutes.js';
import integrationRoutes from './integrationRoutes.js';
import signingRoutes from './signingRoutes.js';
import acceptanceRoutes from './acceptanceRoutes.js';
import invoiceRoutes from './invoiceRoutes.js';
import expenseReportRoutes from './expenseReportRoutes.js';
import { attachActor, restrictAssociateWrites } from '../middleware/actor.js';

const router = express.Router();

router.use(attachActor);
router.use(restrictAssociateWrites);

router.use('/finances', financeRoutes);
router.use('/auth', authRoutes);
router.use('/todos', todoRoutes);
router.use('/hr', hrRoutes);
router.use('/missions', missionRoutes);
router.use('/shares', sharesRoutes);
router.use('/clients', clientRoutes);
router.use('/contracts', contractRoutes);
router.use('/assemblies', assemblyRoutes);
router.use('/associates', associateRoutes);
router.use('/accounting', accountingRoutes);
router.use('/integrations', integrationRoutes);
router.use('/signings', signingRoutes);
router.use('/acceptances', acceptanceRoutes);
router.use('/invoices', invoiceRoutes);
router.use('/expense-reports', expenseReportRoutes);

export default router;
