import { exportHandlers } from '@/lib/federation/export-http';

export const dynamic = 'force-dynamic';

/** One page of a collection of the export of a moved account (#1971), `?after=<id>`. */
export const GET = exportHandlers().page;
