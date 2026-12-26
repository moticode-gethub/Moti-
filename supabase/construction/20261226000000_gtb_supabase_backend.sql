-- GTB school app: Supabase Auth + Postgres social backend.
-- The existing public tables use a small JSONB document shape.  These
-- functions keep that shape while making every mutation owner-checked.

CREATE TABLE IF NOT EXISTS public.gtb_shares (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    item_type text NOT NULL CHECK (item_type IN ('book', 'announcement', 'media')),
    item_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS gtb_shares_user_idx ON public.gtb_shares (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS gtb_shares_item_idx ON public.gtb_shares (item_type, item_id);

ALTER TABLE public.gtb_shares ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS gtb_shares_own_select ON public.gtb_shares;
CREATE POLICY gtb_shares_own_select ON public.gtb_shares
    FOR SELECT TO authenticated
    USING (user_id = auth.uid());
REVOKE INSERT, UPDATE, DELETE ON public.gtb_shares FROM anon, authenticated;
GRANT SELECT ON public.gtb_shares TO authenticated;

-- A student can read their own download history without exposing other
-- students' names or phone numbers through the orders table.
DROP POLICY IF EXISTS orders_own_select ON public.orders;
CREATE POLICY orders_own_select ON public.orders
    FOR SELECT TO authenticated
    USING (data ->> 'buyerUid' = auth.uid()::text);

DROP POLICY IF EXISTS student_phones_own_delete ON public.student_phones;
CREATE POLICY student_phones_own_delete ON public.student_phones
    FOR DELETE TO authenticated
    USING (data ->> 'uid' = auth.uid()::text);

CREATE OR REPLACE FUNCTION public.gtb_require_user()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
    v_uid uuid := auth.uid();
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'You must sign in before using this feature' USING ERRCODE = '42501';
    END IF;
    RETURN v_uid;
END;
$function$;

CREATE OR REPLACE FUNCTION public.gtb_content_table(p_type text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $function$
    SELECT CASE p_type
        WHEN 'book' THEN 'books'
        WHEN 'announcement' THEN 'announcements'
        WHEN 'media' THEN 'media_items'
        ELSE NULL
    END;
$function$;

CREATE OR REPLACE FUNCTION public.gtb_comment_table(p_type text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $function$
    SELECT CASE p_type
        WHEN 'book' THEN 'book_comments'
        WHEN 'announcement' THEN 'announcement_comments'
        WHEN 'media' THEN 'media_comments'
        ELSE NULL
    END;
$function$;

CREATE OR REPLACE FUNCTION public.gtb_item_key(p_type text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $function$
    SELECT CASE p_type
        WHEN 'book' THEN 'bookId'
        WHEN 'announcement' THEN 'announcementId'
        WHEN 'media' THEN 'mediaId'
        ELSE NULL
    END;
$function$;

CREATE OR REPLACE FUNCTION public.gtb_like_key(p_type text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $function$
    SELECT CASE p_type
        WHEN 'book' THEN 'likedBooks'
        WHEN 'announcement' THEN 'likedAnnouncements'
        WHEN 'media' THEN 'likedMedia'
        ELSE NULL
    END;
$function$;

CREATE OR REPLACE FUNCTION public.gtb_save_key(p_type text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $function$
    SELECT CASE p_type
        WHEN 'book' THEN 'savedBooks'
        WHEN 'announcement' THEN 'savedAnnouncements'
        WHEN 'media' THEN 'savedMedia'
        ELSE NULL
    END;
$function$;

CREATE OR REPLACE FUNCTION public.gtb_json_array_contains(
    p_data jsonb,
    p_key text,
    p_value text
)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $function$
DECLARE
    v_array jsonb := COALESCE(p_data -> p_key, '[]'::jsonb);
BEGIN
    IF jsonb_typeof(v_array) IS DISTINCT FROM 'array' THEN
        RETURN false;
    END IF;
    RETURN EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(v_array) AS entry(value)
        WHERE entry.value = p_value
    );
END;
$function$;

CREATE OR REPLACE FUNCTION public.gtb_json_array_set(
    p_data jsonb,
    p_key text,
    p_value text,
    p_present boolean
)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
AS $function$
DECLARE
    v_array jsonb := COALESCE(p_data -> p_key, '[]'::jsonb);
BEGIN
    IF jsonb_typeof(v_array) IS DISTINCT FROM 'array' THEN
        v_array := '[]'::jsonb;
    END IF;
    IF p_present THEN
        IF NOT public.gtb_json_array_contains(p_data, p_key, p_value) THEN
            v_array := v_array || to_jsonb(p_value);
        END IF;
    ELSE
        v_array := COALESCE((
            SELECT jsonb_agg(entry.value)
            FROM jsonb_array_elements_text(v_array) AS entry(value)
            WHERE entry.value <> p_value
        ), '[]'::jsonb);
    END IF;
    RETURN jsonb_set(COALESCE(p_data, '{}'::jsonb), ARRAY[p_key], v_array, true);
END;
$function$;

-- Toggle one like and update the profile array and item counter in one
-- transaction.  Row locks prevent double-tap races.
CREATE OR REPLACE FUNCTION public.gtb_toggle_like(p_type text, p_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
    v_uid uuid := public.gtb_require_user();
    v_table text := public.gtb_content_table(p_type);
    v_like_key text := public.gtb_like_key(p_type);
    v_item jsonb;
    v_profile jsonb;
    v_liked boolean;
    v_count integer;
BEGIN
    IF v_table IS NULL OR v_like_key IS NULL THEN
        RAISE EXCEPTION 'Unknown content type';
    END IF;
    EXECUTE format('SELECT data FROM public.%I WHERE id = $1 FOR UPDATE', v_table)
        INTO v_item USING p_id;
    IF v_item IS NULL THEN
        RAISE EXCEPTION 'Content item not found';
    END IF;
    SELECT data INTO v_profile FROM public.students WHERE id = v_uid::text FOR UPDATE;
    IF v_profile IS NULL THEN
        INSERT INTO public.students (id, data) VALUES (v_uid::text, '{}'::jsonb)
        RETURNING data INTO v_profile;
    END IF;
    v_liked := public.gtb_json_array_contains(v_profile, v_like_key, p_id);
    v_profile := public.gtb_json_array_set(v_profile, v_like_key, p_id, NOT v_liked);
    UPDATE public.students SET data = v_profile WHERE id = v_uid::text;
    v_count := GREATEST(0, COALESCE((v_item ->> 'likesCount')::integer, 0) + CASE WHEN v_liked THEN -1 ELSE 1 END);
    EXECUTE format('UPDATE public.%I SET data = jsonb_set(data, ''{likesCount}'', to_jsonb($2::integer)) WHERE id = $1', v_table)
        USING p_id, v_count;
    RETURN jsonb_build_object('liked', NOT v_liked, 'likesCount', v_count);
END;
$function$;

CREATE OR REPLACE FUNCTION public.gtb_toggle_save(p_type text, p_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
    v_uid uuid := public.gtb_require_user();
    v_table text := public.gtb_content_table(p_type);
    v_save_key text := public.gtb_save_key(p_type);
    v_exists boolean;
    v_profile jsonb;
    v_saved boolean;
BEGIN
    IF v_table IS NULL OR v_save_key IS NULL THEN
        RAISE EXCEPTION 'Unknown content type';
    END IF;
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE id = $1)', v_table)
        INTO v_exists USING p_id;
    IF NOT v_exists THEN
        RAISE EXCEPTION 'Content item not found';
    END IF;
    SELECT data INTO v_profile FROM public.students WHERE id = v_uid::text FOR UPDATE;
    IF v_profile IS NULL THEN
        INSERT INTO public.students (id, data) VALUES (v_uid::text, '{}'::jsonb)
        RETURNING data INTO v_profile;
    END IF;
    v_saved := public.gtb_json_array_contains(v_profile, v_save_key, p_id);
    v_profile := public.gtb_json_array_set(v_profile, v_save_key, p_id, NOT v_saved);
    UPDATE public.students SET data = v_profile WHERE id = v_uid::text;
    RETURN jsonb_build_object('saved', NOT v_saved);
END;
$function$;

CREATE OR REPLACE FUNCTION public.gtb_add_comment(
    p_type text,
    p_item_id text,
    p_text text,
    p_parent_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
    v_uid uuid := public.gtb_require_user();
    v_table text := public.gtb_content_table(p_type);
    v_comment_table text := public.gtb_comment_table(p_type);
    v_item_key text := public.gtb_item_key(p_type);
    v_item jsonb;
    v_profile jsonb;
    v_parent_valid boolean;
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
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE id = $1 AND data ->> $2 = $3)', v_comment_table)
            INTO v_parent_valid USING p_parent_id, v_item_key, p_item_id;
        IF NOT v_parent_valid THEN
            RAISE EXCEPTION 'Reply parent does not belong to this content item';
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

CREATE OR REPLACE FUNCTION public.gtb_delete_comment(p_type text, p_comment_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
    v_uid uuid := public.gtb_require_user();
    v_table text := public.gtb_content_table(p_type);
    v_comment_table text := public.gtb_comment_table(p_type);
    v_item_key text := public.gtb_item_key(p_type);
    v_comment jsonb;
    v_item_id text;
    v_count integer;
    v_deleted integer;
BEGIN
    IF v_table IS NULL OR v_comment_table IS NULL OR v_item_key IS NULL THEN
        RAISE EXCEPTION 'Unknown content type';
    END IF;
    EXECUTE format('SELECT data FROM public.%I WHERE id = $1 FOR UPDATE', v_comment_table)
        INTO v_comment USING p_comment_id;
    IF v_comment IS NULL THEN
        RAISE EXCEPTION 'Comment not found';
    END IF;
    IF v_comment ->> 'authorUid' <> v_uid::text AND NOT public.is_owner_admin() THEN
        RAISE EXCEPTION 'You can only delete your own comment' USING ERRCODE = '42501';
    END IF;
    v_item_id := v_comment ->> v_item_key;
    EXECUTE format('DELETE FROM public.%I WHERE id = $1 OR data ->> ''parentId'' = $1', v_comment_table)
        USING p_comment_id;
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    EXECUTE format('SELECT data FROM public.%I WHERE id = $1 FOR UPDATE', v_table)
        INTO v_comment USING v_item_id;
    v_count := GREATEST(0, COALESCE((v_comment ->> 'commentsCount')::integer, 0) - v_deleted);
    EXECUTE format('UPDATE public.%I SET data = jsonb_set(data, ''{commentsCount}'', to_jsonb($2::integer)) WHERE id = $1', v_table)
        USING v_item_id, v_count;
    RETURN jsonb_build_object('deleted', v_deleted > 0, 'commentsCount', v_count);
END;
$function$;

CREATE OR REPLACE FUNCTION public.gtb_toggle_comment_like(p_type text, p_comment_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
    v_uid uuid := public.gtb_require_user();
    v_comment_table text := public.gtb_comment_table(p_type);
    v_comment jsonb;
    v_profile jsonb;
    v_liked boolean;
    v_count integer;
BEGIN
    IF v_comment_table IS NULL THEN
        RAISE EXCEPTION 'Unknown content type';
    END IF;
    EXECUTE format('SELECT data FROM public.%I WHERE id = $1 FOR UPDATE', v_comment_table)
        INTO v_comment USING p_comment_id;
    IF v_comment IS NULL THEN
        RAISE EXCEPTION 'Comment not found';
    END IF;
    SELECT data INTO v_profile FROM public.students WHERE id = v_uid::text FOR UPDATE;
    IF v_profile IS NULL THEN
        INSERT INTO public.students (id, data) VALUES (v_uid::text, '{}'::jsonb)
        RETURNING data INTO v_profile;
    END IF;
    v_liked := public.gtb_json_array_contains(v_profile, 'likedComments', p_comment_id);
    v_profile := public.gtb_json_array_set(v_profile, 'likedComments', p_comment_id, NOT v_liked);
    UPDATE public.students SET data = v_profile WHERE id = v_uid::text;
    v_count := GREATEST(0, COALESCE((v_comment ->> 'likesCount')::integer, 0) + CASE WHEN v_liked THEN -1 ELSE 1 END);
    EXECUTE format('UPDATE public.%I SET data = jsonb_set(data, ''{likesCount}'', to_jsonb($2::integer)) WHERE id = $1', v_comment_table)
        USING p_comment_id, v_count;
    RETURN jsonb_build_object('liked', NOT v_liked, 'likesCount', v_count);
END;
$function$;

CREATE OR REPLACE FUNCTION public.gtb_record_share(p_type text, p_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
    v_uid uuid := public.gtb_require_user();
    v_table text := public.gtb_content_table(p_type);
    v_item jsonb;
    v_count integer;
BEGIN
    IF v_table IS NULL THEN
        RAISE EXCEPTION 'Unknown content type';
    END IF;
    EXECUTE format('SELECT data FROM public.%I WHERE id = $1 FOR UPDATE', v_table)
        INTO v_item USING p_id;
    IF v_item IS NULL THEN
        RAISE EXCEPTION 'Content item not found';
    END IF;
    INSERT INTO public.gtb_shares (user_id, item_type, item_id) VALUES (v_uid, p_type, p_id);
    v_count := COALESCE((v_item ->> 'sharesCount')::integer, 0) + 1;
    EXECUTE format('UPDATE public.%I SET data = jsonb_set(data, ''{sharesCount}'', to_jsonb($2::integer)) WHERE id = $1', v_table)
        USING p_id, v_count;
    RETURN jsonb_build_object('shared', true, 'sharesCount', v_count);
END;
$function$;

-- Only the new owner-checked functions are exposed to browser roles.
REVOKE ALL ON FUNCTION public.gtb_toggle_like(text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gtb_toggle_save(text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gtb_add_comment(text, text, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gtb_delete_comment(text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gtb_toggle_comment_like(text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gtb_record_share(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gtb_toggle_like(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.gtb_toggle_save(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.gtb_add_comment(text, text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.gtb_delete_comment(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.gtb_toggle_comment_like(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.gtb_record_share(text, text) TO authenticated;

-- Legacy convenience functions could expose data or change counters without
-- an ownership check.  The revised app does not call them.
REVOKE ALL ON FUNCTION public.media_like_delta(text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.auth_email_for_phone(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.orders_for_phone(text) FROM PUBLIC, anon, authenticated;

-- Starter content makes the real database useful on first launch.  Existing
-- rows are never overwritten by this migration.
INSERT INTO public.books (id, data) VALUES
    ('book-python-everybody', '{"title":"Python for Everybody","author":"Dr. Chuck / freeCodeCamp","category":"Programming","language":"English","description":"A friendly introduction to Python, data structures and web basics.","downloadUrl":"https://www.freecodecamp.org/","fileName":"Python for Everybody","coverImage":"","likesCount":0,"commentsCount":0,"sharesCount":0,"createdAt":1798000000000}'::jsonb),
    ('book-eloquent-javascript', '{"title":"Eloquent JavaScript","author":"Marijn Haverbeke","category":"Programming","language":"English","description":"Learn modern JavaScript through practical programs and exercises.","downloadUrl":"https://eloquentjavascript.net/","fileName":"Eloquent JavaScript","coverImage":"","likesCount":0,"commentsCount":0,"sharesCount":0,"createdAt":1798000000001}'::jsonb),
    ('book-herrega-barnootaa', '{"title":"Herrega Barnootaa","author":"GTBCSS Study Team","category":"Mathematics","language":"Afaan Oromoo","description":"Herrega barnootaa sadarkaa sekondarii fi qormaataaf qopheessuuf.","downloadUrl":"https://www.freecodecamp.org/","fileName":"Herrega Barnootaa","coverImage":"","likesCount":0,"commentsCount":0,"sharesCount":0,"createdAt":1798000000002}'::jsonb)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.announcements (id, data) VALUES
    ('announcement-welcome', '{"title":"Barnoota Dijitaalaa Baga Nagaan Balle","body":"Kitaabota, audio, video fi meeshaalee barnootaa bilisaan fayyadamaa. Account banachuu fi yaada, jaalladhuu, favorite fi share gochuu dandeessu.","category":"Official Notice","eventDate":"Every day","location":"GTBCSS Digital Library","imageUrl":"","likesCount":0,"commentsCount":0,"sharesCount":0,"createdAt":1798000000010}'::jsonb),
    ('announcement-study-plan', '{"title":"Qormaataaf Qopheessuu: Study Plan","body":"Meeshaalee Barnoota irratti guyyaa qormaata kee ka’i, goalii guyyaa kee godhi fi flashcards-nim shaakali.","category":"Study Guide","eventDate":"Grade 9–12","location":"Online","imageUrl":"","likesCount":0,"commentsCount":0,"sharesCount":0,"createdAt":1798000000011}'::jsonb)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.media_items (id, data) VALUES
    ('media-science-video', '{"title":"Science Lesson — Watch and Learn","speaker":"GTBCSS","kind":"video","language":"English","description":"A short visual science lesson for secondary students.","mediaUrl":"https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4","coverImage":"","likesCount":0,"commentsCount":0,"sharesCount":0,"createdAt":1798000000020}'::jsonb),
    ('media-afaan-oromoo-audio', '{"title":"Afaan Oromoo Listening Lesson","speaker":"GTBCSS","kind":"audio","language":"Afaan Oromoo","description":"Listening practice for vocabulary and pronunciation.","mediaUrl":"https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3","coverImage":"","likesCount":0,"commentsCount":0,"sharesCount":0,"createdAt":1798000000021}'::jsonb)
ON CONFLICT (id) DO NOTHING;
