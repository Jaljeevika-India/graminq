-- First build of admin_wb_summary (applied once; later rebuilds follow imports and state loads, see
-- services/analytics.py refresh_summary). On a database without water bodies this is instant.
SELECT jj_refresh_admin_summary();
