-- The Auth service invokes this trigger as supabase_auth_admin.  Trigger
-- functions cannot be called as ordinary SQL functions, so this grant does
-- not expose profile writes to browser roles.
GRANT EXECUTE ON FUNCTION public.gtb_handle_new_user() TO supabase_auth_admin;
