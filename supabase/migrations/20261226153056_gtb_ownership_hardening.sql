-- GTB ownership and atomic-write hardening.
-- Apply after 20261226151749_gtb_profile_trigger_auth_grant.  The original
-- project migration has remote version 20261226150647; do not reapply it.

-- Browser roles keep read access only where the app needs it.  In particular,
-- anonymous users must not be able to create orders or read student profiles.
REVOKE ALL ON public.admins FROM anon, authenticated;
REVOKE ALL ON public.students, public.student_phones, public.orders FROM anon, authenticated;
GRANT SELECT ON public.students, public.student_phones, public.orders TO authenticated;

REVOKE ALL ON public.book_comments, public.announcement_comments, public.media_comments FROM anon, authenticated;
GRANT SELECT ON public.book_comments, public.announcement_comments, public.media_comments TO anon, authenticated;

-- Content remains publicly readable.  Authenticated content writes remain
-- subject to the existing owner-admin RLS policies.
REVOKE ALL ON public.books, public.announcements, public.media_items FROM anon, authenticated;
GRANT SELECT ON public.books, public.announcements, public.media_items TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON public.books, public.announcements, public.media_items TO authenticated;

REVOKE ALL ON public.gtb_shares FROM anon, authenticated;
GRANT SELECT ON public.gtb_shares TO authenticated;

-- Direct comment writes bypass reply validation and counter updates.  The
-- security-definer functions below are the only browser write path.
DROP POLICY IF EXISTS book_comments_insert ON public.book_comments;
DROP POLICY IF EXISTS book_comments_delete ON public.book_comments;
DROP POLICY IF EXISTS announcement_comments_insert ON public.announcement_comments;
DROP POLICY IF EXISTS announcement_comments_delete ON public.announcement_comments;
DROP POLICY IF EXISTS media_comments_insert ON public.media_comments;
DROP POLICY IF EXISTS media_comments_delete ON public.media_comments;

-- Profile and phone rows are changed by gtb_save_profile, which derives the
-- Auth uid/email and reconciles phone ownership in one transaction.
DROP POLICY IF EXISTS students_insert ON public.students;
DROP POLICY IF EXISTS students_update ON public.students;
DROP POLICY IF EXISTS student_phones_insert ON public.student_phones;
DROP POLICY IF EXISTS student_phones_update ON public.student_phones;
DROP POLICY IF EXISTS student_phones_own_delete ON public.student_phones;

-- Orders are created by gtb_record_order.  Keep own/admin reads, but remove
-- anonymous and arbitrary authenticated inserts/updates/deletes.
DROP POLICY IF EXISTS orders_insert ON public.orders;
DROP POLICY IF EXISTS orders_admin_update ON public.orders;
DROP POLICY IF EXISTS orders_admin_delete ON public.orders;

-- Definer functions must not resolve objects through a writable schema.  All
-- application objects and auth functions in their bodies are schema-qualified;
-- pg_catalog remains implicitly available for built-in functions.
ALTER FUNCTION public.gtb_require_user() SET search_path = '';
ALTER FUNCTION public.gtb_toggle_like(text, text) SET search_path = '';
ALTER FUNCTION public.gtb_toggle_save(text, text) SET search_path = '';
ALTER FUNCTION public.gtb_add_comment(text, text, text, text) SET search_path = '';
ALTER FUNCTION public.gtb_delete_comment(text, text) SET search_path = '';
ALTER FUNCTION public.gtb_toggle_comment_like(text, text) SET search_path = '';
ALTER FUNCTION public.gtb_record_share(text, text) SET search_path = '';
ALTER FUNCTION public.gtb_handle_new_user() SET search_path = '';
ALTER FUNCTION public.is_owner_admin() SET search_path = '';
ALTER FUNCTION public.auth_email_for_phone(text) SET search_path = '';
ALTER FUNCTION public.orders_for_phone(text) SET search_path = '';
ALTER FUNCTION public.media_like_delta(text, integer) SET search_path = '';

REVOKE ALL ON FUNCTION public.is_owner_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_owner_admin() TO anon, authenticated;
REVOKE ALL ON FUNCTION public.auth_email_for_phone(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.orders_for_phone(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.media_like_delta(text, integer) FROM PUBLIC, anon, authenticated;

-- Add comments only through the validated function.  Replies are one level
-- deep and must belong to the same content item as their parent.
CREATE OR REPLACE FUNCTION public.gtb_add_comment(
    p_type text,
    p_item_id text,
    p_text text,
    p_parent_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
    v_uid uuid := public.gtb_require_user();
    v_table text := public.gtb_content_table(p_type);
    v_comment_table text := public.gtb_comment_table(p_type);
    v_item_key text := public.gtb_item_key(p_type);
    v_item jsonb;
    v_parent jsonb;
    v_profile jsonb;
    v_comment_id text := gen_random_uuid()::text;
    v_data jsonb;
    v_count integer;
BEGIN
    IF v_table IS NULL OR v_comment_table IS NULL OR v_item_key IS NULL THEN
        RAISE EXCEPTION 'Unknown content type';
    END IF;
    IF p_text IS NULL OR length(trim(p_text)) = 0 OR length(p_text) > 1000 THEN
        RAISE EXCEPTION 'Comment must contain between 1 and 1000 characters';
    END IF;
    EXECUTE format('SELECT data FROM public.%I WHERE id = $1 FOR UPDATE', v_table)
        INTO v_item USING p_item_id;
    IF v_item IS NULL THEN
        RAISE EXCEPTION 'Content item not found';
    END IF;
    IF p_parent_id IS NOT NULL AND p_parent_id <> '' THEN
        EXECUTE format('SELECT data FROM public.%I WHERE id = $1 AND data ->> $2 = $3', v_comment_table)
            INTO v_parent USING p_parent_id, v_item_key, p_item_id;
        IF v_parent IS NULL THEN
            RAISE EXCEPTION 'Reply parent does not belong to this content item';
        END IF;
        IF COALESCE(v_parent ->> 'parentId', '') <> '' THEN
            RAISE EXCEPTION 'Replies must be attached to a top-level comment';
        END IF;
    END IF;
    SELECT data INTO v_profile FROM public.students WHERE id = v_uid::text FOR UPDATE;
    IF v_profile IS NULL THEN
        INSERT INTO public.students (id, data) VALUES (v_uid::text, '{}'::jsonb)
        RETURNING data INTO v_profile;
    END IF;
    v_data := jsonb_build_object(
        v_item_key, p_item_id,
        'authorUid', v_uid::text,
        'authorName', COALESCE(NULLIF(v_profile ->> 'name', ''), 'Student'),
        'authorPhoto', COALESCE(v_profile ->> 'photoThumb', v_profile ->> 'photoUrl', ''),
        'text', trim(p_text),
        'parentId', COALESCE(p_parent_id, ''),
        'likesCount', 0,
        'createdAt', floor(extract(epoch FROM now()) * 1000)::bigint
    );
    EXECUTE format('INSERT INTO public.%I (id, data) VALUES ($1, $2)', v_comment_table)
        USING v_comment_id, v_data;
    v_count := COALESCE((v_item ->> 'commentsCount')::integer, 0) + 1;
    EXECUTE format('UPDATE public.%I SET data = jsonb_set(jsonb_set(data, ''{commentsCount}'', to_jsonb($2::integer)), ''{lastCommentId}'', to_jsonb($3::text)) WHERE id = $1', v_table)
        USING p_item_id, v_count, v_comment_id;
    RETURN jsonb_build_object('id', v_comment_id, 'data', v_data);
END;
$function$;

-- Delete a comment thread without deleting another author's replies.  A
-- non-author can delete only a thread whose every comment belongs to them;
-- an owner-admin may moderate the complete thread.  Content is locked before
-- the comment so counter updates and comment creation serialize consistently.
CREATE OR REPLACE FUNCTION public.gtb_delete_comment(p_type text, p_comment_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
    v_uid uuid := public.gtb_require_user();
    v_table text := public.gtb_content_table(p_type);
    v_comment_table text := public.gtb_comment_table(p_type);
    v_item_key text := public.gtb_item_key(p_type);
    v_comment jsonb;
    v_item jsonb;
    v_item_id text;
    v_is_admin boolean;
    v_foreign bigint;
    v_deleted integer;
    v_count integer;
BEGIN
    IF v_table IS NULL OR v_comment_table IS NULL OR v_item_key IS NULL THEN
        RAISE EXCEPTION 'Unknown content type';
    END IF;
    EXECUTE format('SELECT data FROM public.%I WHERE id = $1', v_comment_table)
        INTO v_comment USING p_comment_id;
    IF v_comment IS NULL THEN
        RAISE EXCEPTION 'Comment not found';
    END IF;
    v_item_id := v_comment ->> v_item_key;
    IF v_item_id IS NULL OR v_item_id = '' THEN
        RAISE EXCEPTION 'Comment does not belong to this content type';
    END IF;
    EXECUTE format('SELECT data FROM public.%I WHERE id = $1 FOR UPDATE', v_table)
        INTO v_item USING v_item_id;
    IF v_item IS NULL THEN
        RAISE EXCEPTION 'Content item not found';
    END IF;
    EXECUTE format('SELECT data FROM public.%I WHERE id = $1 FOR UPDATE', v_comment_table)
        INTO v_comment USING p_comment_id;
    v_is_admin := COALESCE(public.is_owner_admin(), false);
    IF COALESCE(v_comment ->> 'authorUid', '') <> v_uid::text AND NOT v_is_admin THEN
        RAISE EXCEPTION 'You can only delete your own comment' USING ERRCODE = '42501';
    END IF;

    EXECUTE format(
        'WITH RECURSIVE thread AS (
            SELECT id, data FROM public.%I WHERE id = $1
            UNION
            SELECT c.id, c.data FROM public.%I AS c
            JOIN thread AS t ON c.data ->> ''parentId'' = t.id
        )
        SELECT count(*) FROM thread
        WHERE COALESCE(data ->> ''authorUid'', '''') <> $2',
        v_comment_table, v_comment_table)
        INTO v_foreign USING p_comment_id, v_uid::text;
    IF v_foreign > 0 AND NOT v_is_admin THEN
        RAISE EXCEPTION 'You can only delete comments and replies that you authored' USING ERRCODE = '42501';
    END IF;

    IF v_is_admin THEN
        EXECUTE format(
            'WITH RECURSIVE thread AS (
                SELECT id, data FROM public.%I WHERE id = $1
                UNION
                SELECT c.id, c.data FROM public.%I AS c
                JOIN thread AS t ON c.data ->> ''parentId'' = t.id
            )
            DELETE FROM public.%I WHERE id IN (SELECT id FROM thread)',
            v_comment_table, v_comment_table, v_comment_table)
            USING p_comment_id;
    ELSE
        EXECUTE format(
            'WITH RECURSIVE thread AS (
                SELECT id, data FROM public.%I WHERE id = $1
                UNION
                SELECT c.id, c.data FROM public.%I AS c
                JOIN thread AS t ON c.data ->> ''parentId'' = t.id
            )
            DELETE FROM public.%I
            WHERE id IN (SELECT id FROM thread)
              AND COALESCE(data ->> ''authorUid'', '''') = $2',
            v_comment_table, v_comment_table, v_comment_table)
            USING p_comment_id, v_uid::text;
    END IF;
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    v_count := GREATEST(0, COALESCE((v_item ->> 'commentsCount')::integer, 0) - v_deleted);
    EXECUTE format('UPDATE public.%I SET data = jsonb_set(data, ''{commentsCount}'', to_jsonb($2::integer)) WHERE id = $1', v_table)
        USING v_item_id, v_count;
    RETURN jsonb_build_object('deleted', v_deleted > 0, 'commentsCount', v_count);
END;
$function$;

-- Atomically update an own profile and its optional phone mapping.  Client
-- supplied uid/email/verification/social fields are deliberately ignored.
CREATE OR REPLACE FUNCTION public.gtb_save_profile(p_profile jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
    v_uid uuid := public.gtb_require_user();
    v_profile jsonb;
    v_auth_email text;
    v_verified boolean;
    v_now_ms bigint;
    v_fields text[] := ARRAY[
        'name', 'grade', 'section', 'studentId', 'gender', 'birthDate',
        'region', 'city', 'address', 'guardianName', 'guardianPhone', 'bio',
        'photoUrl', 'photoThumb'
    ];
    v_key text;
    v_value text;
    v_old_phone text;
    v_new_phone text;
    v_old_digits text;
    v_new_digits text;
    v_phone_row jsonb;
BEGIN
    IF p_profile IS NULL OR jsonb_typeof(p_profile) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION 'Profile must be a JSON object';
    END IF;
    SELECT u.email, (u.email_confirmed_at IS NOT NULL)
        INTO v_auth_email, v_verified
        FROM auth.users u WHERE u.id = v_uid;
    IF v_auth_email IS NULL THEN
        v_auth_email := auth.jwt() ->> 'email';
    END IF;
    v_now_ms := floor(extract(epoch FROM now()) * 1000)::bigint;
    SELECT data INTO v_profile FROM public.students WHERE id = v_uid::text FOR UPDATE;
    IF v_profile IS NULL THEN
        INSERT INTO public.students (id, data)
        VALUES (v_uid::text, jsonb_build_object('uid', v_uid::text, 'createdAt', v_now_ms))
        RETURNING data INTO v_profile;
    END IF;
    v_profile := COALESCE(v_profile, '{}'::jsonb);

    FOREACH v_key IN ARRAY v_fields LOOP
        IF jsonb_exists(p_profile, v_key) THEN
            IF jsonb_typeof(p_profile -> v_key) IS DISTINCT FROM 'string' THEN
                RAISE EXCEPTION 'Profile field % must be text', v_key;
            END IF;
            v_value := p_profile ->> v_key;
            IF v_key = 'name' AND (length(trim(v_value)) = 0 OR length(v_value) > 80) THEN
                RAISE EXCEPTION 'Name must contain between 1 and 80 characters';
            END IF;
            IF (length(v_value) > CASE
                WHEN v_key = 'bio' THEN 5000
                WHEN v_key IN ('photoUrl', 'photoThumb') THEN 5000000
                ELSE 1000
            END) THEN
                RAISE EXCEPTION 'Profile field % is too long', v_key;
            END IF;
            v_profile := jsonb_set(v_profile, ARRAY[v_key], to_jsonb(v_value), true);
        END IF;
    END LOOP;

    v_old_phone := COALESCE(v_profile ->> 'phone', '');
    IF jsonb_exists(p_profile, 'phone') THEN
        IF jsonb_typeof(p_profile -> 'phone') IS DISTINCT FROM 'string'
           AND p_profile -> 'phone' <> 'null'::jsonb THEN
            RAISE EXCEPTION 'Phone must be text';
        END IF;
        v_new_phone := COALESCE(p_profile ->> 'phone', '');
    ELSE
        v_new_phone := v_old_phone;
    END IF;
    v_old_digits := regexp_replace(v_old_phone, '\D', '', 'g');
    v_new_digits := regexp_replace(v_new_phone, '\D', '', 'g');
    IF length(v_new_digits) > 0 AND (length(v_new_digits) < 8 OR length(v_new_digits) > 15) THEN
        RAISE EXCEPTION 'Phone number must contain between 8 and 15 digits';
    END IF;

    -- Remove the old mapping only when it belongs to this Auth user.  A
    -- conflict on the new primary key rolls back the entire profile update.
    IF v_old_digits <> '' AND v_old_digits <> v_new_digits THEN
        DELETE FROM public.student_phones
        WHERE id = v_old_digits AND data ->> 'uid' = v_uid::text;
    END IF;
    IF v_new_digits <> '' THEN
        SELECT data INTO v_phone_row FROM public.student_phones WHERE id = v_new_digits FOR UPDATE;
        IF v_phone_row IS NOT NULL AND COALESCE(v_phone_row ->> 'uid', '') <> v_uid::text THEN
            RAISE EXCEPTION 'Phone number is already registered'
                USING ERRCODE = '23505', DETAIL = 'gtb_phone_taken';
        END IF;
        IF v_phone_row IS NULL THEN
            INSERT INTO public.student_phones (id, data) VALUES (
                v_new_digits,
                jsonb_build_object(
                    'phone', v_new_phone,
                    'authEmail', COALESCE(v_auth_email, ''),
                    'uid', v_uid::text,
                    'updatedAt', v_now_ms
                )
            );
        ELSE
            UPDATE public.student_phones SET data = jsonb_build_object(
                'phone', v_new_phone,
                'authEmail', COALESCE(v_auth_email, ''),
                'uid', v_uid::text,
                'updatedAt', v_now_ms
            ) WHERE id = v_new_digits AND data ->> 'uid' = v_uid::text;
        END IF;
    END IF;

    v_profile := jsonb_set(v_profile, '{uid}', to_jsonb(v_uid::text), true);
    IF COALESCE(v_auth_email, '') <> '' THEN
        v_profile := jsonb_set(v_profile, '{email}', to_jsonb(v_auth_email), true);
        v_profile := jsonb_set(v_profile, '{authEmail}', to_jsonb(v_auth_email), true);
    END IF;
    IF v_verified IS NOT NULL THEN
        v_profile := jsonb_set(v_profile, '{emailVerified}', to_jsonb(v_verified), true);
    END IF;
    IF NOT jsonb_exists(v_profile, 'createdAt') THEN
        v_profile := jsonb_set(v_profile, '{createdAt}', to_jsonb(v_now_ms), true);
    END IF;
    v_profile := jsonb_set(v_profile, '{updatedAt}', to_jsonb(v_now_ms), true);
    v_profile := jsonb_set(v_profile, '{phone}', to_jsonb(v_new_phone), true);
    UPDATE public.students SET data = v_profile WHERE id = v_uid::text;
    RETURN jsonb_build_object('id', v_uid::text, 'data', v_profile);
END;
$function$;

-- Clear only download/save lists; likes and profile details are untouched.
CREATE OR REPLACE FUNCTION public.gtb_clear_saved()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
    v_uid uuid := public.gtb_require_user();
    v_profile jsonb;
BEGIN
    SELECT data INTO v_profile FROM public.students WHERE id = v_uid::text FOR UPDATE;
    IF v_profile IS NULL THEN
        INSERT INTO public.students (id, data) VALUES (v_uid::text, '{}'::jsonb)
        RETURNING data INTO v_profile;
    END IF;
    v_profile := jsonb_set(COALESCE(v_profile, '{}'::jsonb), '{savedBooks}', '[]'::jsonb, true);
    v_profile := jsonb_set(v_profile, '{savedAnnouncements}', '[]'::jsonb, true);
    v_profile := jsonb_set(v_profile, '{savedMedia}', '[]'::jsonb, true);
    v_profile := jsonb_set(v_profile, '{updatedAt}', to_jsonb(floor(extract(epoch FROM now()) * 1000)::bigint), true);
    UPDATE public.students SET data = v_profile WHERE id = v_uid::text;
    RETURN jsonb_build_object('id', v_uid::text, 'data', v_profile);
END;
$function$;

-- Create a download record from server-side Auth and book data.  The browser
-- cannot choose another buyer uid or overwrite an existing order by id.
CREATE OR REPLACE FUNCTION public.gtb_record_order(
    p_book_id text,
    p_buyer_name text,
    p_buyer_phone text,
    p_tx_id text DEFAULT 'FREE-ACCESS'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
    v_uid uuid := public.gtb_require_user();
    v_book jsonb;
    v_name text := trim(COALESCE(p_buyer_name, ''));
    v_phone text := COALESCE(p_buyer_phone, '');
    v_digits text := regexp_replace(COALESCE(p_buyer_phone, ''), '\D', '', 'g');
    v_tx text := trim(COALESCE(NULLIF(p_tx_id, ''), 'FREE-ACCESS'));
    v_id text := gen_random_uuid()::text;
    v_data jsonb;
BEGIN
    IF length(v_name) = 0 OR length(v_name) > 120 THEN
        RAISE EXCEPTION 'Buyer name must contain between 1 and 120 characters';
    END IF;
    IF length(v_phone) > 100 OR length(v_digits) < 8 OR length(v_digits) > 15 THEN
        RAISE EXCEPTION 'Buyer phone must contain between 8 and 15 digits';
    END IF;
    IF length(v_tx) > 200 THEN
        RAISE EXCEPTION 'Order note is too long';
    END IF;
    SELECT data INTO v_book FROM public.books WHERE id = p_book_id;
    IF v_book IS NULL THEN
        RAISE EXCEPTION 'Textbook not found';
    END IF;
    v_data := jsonb_build_object(
        'bookId', p_book_id,
        'bookTitle', COALESCE(v_book ->> 'title', p_book_id),
        'downloadUrl', COALESCE(v_book ->> 'downloadUrl', ''),
        'buyerName', v_name,
        'buyerPhone', v_phone,
        'buyerUid', v_uid::text,
        'txId', v_tx,
        'status', 'Completed',
        'createdAt', floor(extract(epoch FROM now()) * 1000)::bigint
    );
    INSERT INTO public.orders (id, data) VALUES (v_id, v_data);
    RETURN jsonb_build_object('id', v_id, 'data', v_data);
END;
$function$;

REVOKE ALL ON FUNCTION public.gtb_add_comment(text, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gtb_delete_comment(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gtb_save_profile(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gtb_clear_saved() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gtb_record_order(text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gtb_add_comment(text, text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.gtb_delete_comment(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.gtb_save_profile(jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.gtb_clear_saved() TO authenticated;
GRANT EXECUTE ON FUNCTION public.gtb_record_order(text, text, text, text) TO authenticated;
