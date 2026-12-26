-- Create a minimal profile in the same database transaction as Auth signup.
-- The browser can enrich this row later; social actions never depend on a
-- second client request succeeding.

CREATE OR REPLACE FUNCTION public.gtb_handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
    v_email text := COALESCE(NEW.email, '');
    v_name text := COALESCE(
        NULLIF(NEW.raw_user_meta_data ->> 'full_name', ''),
        NULLIF(split_part(v_email, '@', 1), ''),
        'Student'
    );
    v_created_ms bigint := COALESCE(
        floor(extract(epoch FROM NEW.created_at) * 1000)::bigint,
        floor(extract(epoch FROM now()) * 1000)::bigint
    );
BEGIN
    INSERT INTO public.students (id, data)
    VALUES (
        NEW.id::text,
        jsonb_build_object(
            'uid', NEW.id::text,
            'name', v_name,
            'email', v_email,
            'authEmail', v_email,
            'emailVerified', NEW.email_confirmed_at IS NOT NULL,
            'likedBooks', '[]'::jsonb,
            'likedAnnouncements', '[]'::jsonb,
            'likedMedia', '[]'::jsonb,
            'likedComments', '[]'::jsonb,
            'savedBooks', '[]'::jsonb,
            'savedAnnouncements', '[]'::jsonb,
            'savedMedia', '[]'::jsonb,
            'createdAt', v_created_ms,
            'updatedAt', v_created_ms
        )
    )
    ON CONFLICT (id) DO UPDATE
    SET data = public.students.data || jsonb_build_object(
        'emailVerified', NEW.email_confirmed_at IS NOT NULL,
        'authEmail', CASE WHEN COALESCE(public.students.data ->> 'authEmail', '') = '' THEN v_email ELSE public.students.data ->> 'authEmail' END
    );
    RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS gtb_handle_new_user ON auth.users;
CREATE TRIGGER gtb_handle_new_user
    AFTER INSERT ON auth.users
    FOR EACH ROW EXECUTE FUNCTION public.gtb_handle_new_user();

REVOKE ALL ON FUNCTION public.gtb_handle_new_user() FROM PUBLIC, anon, authenticated;

-- Backfill only missing profiles; never overwrite an existing student's data.
INSERT INTO public.students (id, data)
SELECT
    u.id::text,
    jsonb_build_object(
        'uid', u.id::text,
        'name', COALESCE(NULLIF(u.raw_user_meta_data ->> 'full_name', ''), NULLIF(split_part(COALESCE(u.email, ''), '@', 1), ''), 'Student'),
        'email', COALESCE(u.email, ''),
        'authEmail', COALESCE(u.email, ''),
        'emailVerified', u.email_confirmed_at IS NOT NULL,
        'likedBooks', '[]'::jsonb,
        'likedAnnouncements', '[]'::jsonb,
        'likedMedia', '[]'::jsonb,
        'likedComments', '[]'::jsonb,
        'savedBooks', '[]'::jsonb,
        'savedAnnouncements', '[]'::jsonb,
        'savedMedia', '[]'::jsonb,
        'createdAt', COALESCE(floor(extract(epoch FROM u.created_at) * 1000)::bigint, floor(extract(epoch FROM now()) * 1000)::bigint),
        'updatedAt', COALESCE(floor(extract(epoch FROM u.created_at) * 1000)::bigint, floor(extract(epoch FROM now()) * 1000)::bigint)
    )
FROM auth.users u
ON CONFLICT (id) DO NOTHING;
