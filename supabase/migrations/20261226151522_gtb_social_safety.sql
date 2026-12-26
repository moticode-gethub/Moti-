-- GTB social safety follow-up.  Apply after 20261226150647; do not
-- reapply the original migration because its version and schema history differ.

DROP POLICY IF EXISTS student_phones_own_delete ON public.student_phones;
CREATE POLICY student_phones_own_delete ON public.student_phones
    FOR DELETE TO authenticated
    USING (data ->> 'uid' = auth.uid()::text);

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

REVOKE ALL ON FUNCTION public.gtb_add_comment(text, text, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gtb_delete_comment(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gtb_add_comment(text, text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.gtb_delete_comment(text, text) TO authenticated;
