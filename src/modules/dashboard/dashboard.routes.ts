import { Router } from 'express';
import { withConnection } from '../../shared/db/pool.js';
import { requireAuth } from '../../shared/middleware/auth.js';
import { sendSuccess } from '../../shared/http/response.js';

type DashboardRow = Record<string, unknown> & { PostBookingId: number };

export const dashboardRouter = Router();
dashboardRouter.use(requireAuth);

dashboardRouter.get('/', async (req, res, next) => {
  try {
    const asOf = typeof req.query.asOf === 'string' ? req.query.asOf : null;
    const { recordsets, cases } = await withConnection(async (db) => {
      const [dashboardResult, caseResult] = await Promise.all([
        db.execute('CALL usp_GetDashboard(:asOf, :upcomingDays)', {
          asOf: asOf ? new Date(asOf) : null,
          upcomingDays: 7,
        }),
        db.execute('SELECT PostBookingId,PreBookingId FROM postbookings'),
      ]);
      const dashboardRows = (dashboardResult[0] as unknown as Array<Array<Record<string, unknown>>>);
      return {
        recordsets: dashboardRows,
        cases: caseResult[0] as Array<DashboardRow>,
      };
    });
    const [tiles, needsAttention, todayUpcoming, monthPlanned] = recordsets;
    if (!tiles?.[0] || !needsAttention || !todayUpcoming || !monthPlanned) {
      throw new Error('The dashboard procedure returned an incomplete response.');
    }
    const preBookingIdByPostBookingId = new Map(cases.map((item) => [item.PostBookingId, item.PreBookingId]));
    const withPreBookingId = <T extends DashboardRow>(rows: T[]) =>
      rows.map((row) => ({ ...row, PreBookingId: preBookingIdByPostBookingId.get(row.PostBookingId) }));
    sendSuccess(res, {
      tiles: tiles[0],
      needsAttention: withPreBookingId(needsAttention as DashboardRow[]),
      todayUpcoming,
      monthPlanned: withPreBookingId(monthPlanned as DashboardRow[]),
    });
  } catch (error) {
    next(error);
  }
});
