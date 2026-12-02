import { exportHandlers } from '@/lib/federation/export-http';

export const dynamic = 'force-dynamic';

/** Media file of the export of a moved account (#1971): `/ap/export/<handle>/media/<id>`, HTTP `Range`. */
export const GET = exportHandlers().media;
