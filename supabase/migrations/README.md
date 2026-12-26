# GTBCSS Supabase migrations

The remote project already contains the original backend migration as
`20261226150647` (`gtb_supabase_backend`). The construction source copy is
preserved at `../construction/20261226000000_gtb_supabase_backend.sql`, outside
this applyable folder, because its version and history differ from the remote
row. Do not rename it to impersonate the remote migration or apply both versions.
A fresh database needs a separately verified baseline.

For this remote project, the follow-up order is:

1. `20261226151522_gtb_social_safety.sql`
2. `20261226151722_gtb_profile_trigger.sql`
3. `20261226151749_gtb_profile_trigger_auth_grant.sql`
4. `20261226153056_gtb_ownership_hardening.sql`

The last migration is the ownership/atomic-write hardening applied remotely.
It adds `gtb_save_profile`, `gtb_clear_saved`, and `gtb_record_order`, removes
direct browser writes to sensitive JSONB tables, validates comment threads,
and sets definer-function search paths to an empty string.
