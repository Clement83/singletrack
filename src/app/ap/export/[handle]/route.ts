import { exportHandlers } from '@/lib/federation/export-http';

export const dynamic = 'force-dynamic';

/** Manifest of the export of a moved account (#1971), signed by its `movedTo` actor only. */
export const GET = exportHandlers().manifest;
