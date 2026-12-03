import { validatePaperRows } from "@/lib/paperResults";
import { NextRequest, NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { issueToken, verifyToken, bearerFrom } from "@/lib/adminToken";
import { renderCertificate, SAMPLE_SNAPSHOT, starterFields } from "@/lib/certificate";
import { parseGrade, matchesGrade } from "@/lib/grades";
import { normalizeExamQuestions } from "@/lib/assessmentMedia";

// Where a certificate's QR code and verification line point. Set
// NEXT_PUBLIC_STUDENT_URL if the student site moves.
const STUDENT_SITE = (process.env.NEXT_PUBLIC_STUDENT_URL || "https://giftededu.tech")
  .replace(/\/$/, "");

// ── Helpers ────────────────────────────────────────────────────────────────

function ok(data: unknown) {
  return NextResponse.json(data);
}

function err(msg: string, status = 400) {
  return NextResponse.json({ error: msg }, { status });
}

// Convert snake_case Supabase rows to the camelCase shape pages expect,
// and remap `id` → `_id` so existing pages work without modification.
// Columns whose contents are keyed by names this code does not own, so
// renaming anything inside them silently detaches the data from whatever
// reads it.
//
// registrations.answers is the case that made this necessary. Its keys are the
// form's own field keys, first_name, school_name, mobile_number. cam() was
// turning those into firstName, schoolName, mobileNumber, so the review panel
// looked up answers["first_name"], found nothing, and reported every one of
// them as "Left blank" while the row in the database held the real values.
// Only email and grade survived, because they have no underscore to convert.
//
// A quiz's questions[].answers is an array of strings, which passes through
// this branch identically, so nothing else changes.
const OPAQUE_KEYS = new Set(["answers"]);

function camValue(value: unknown): unknown {
  // JSON fields can contain arrays inside arrays. In particular,
  // questions[].answerMedia is AssessmentMedia[][] (one image list per
  // option). Calling cam() directly on an inner array turns its numeric keys
  // into an object such as { "0": {...} }, so the admin receives no usable
  // answer-image array even though Postgres stored it correctly.
  if (Array.isArray(value)) return value.map(camValue);
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return cam(value as Record<string, unknown>);
  }
  return value;
}

function cam(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "id") {
      out["_id"] = v;
      out["id"] = v;
      continue;
    }
    if (OPAQUE_KEYS.has(k)) {
      out[k] = v;
      continue;
    }
    const camel = k.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    out[camel] = camValue(v);
  }
  return out;
}

function rows(data: Record<string, unknown>[] | null) {
  return (data ?? []).map(cam);
}

// PostgREST answers with at most 1000 rows and says nothing about the rest.
// A select that can legitimately match more than that silently returns a
// prefix, and anything counted from it is quietly wrong: the exam sittings
// list read 1000 of 1274 candidates and so reported 268 of 338 for a physics
// paper, 18 submitted where 35 had submitted.
//
// Pass a function that builds the query, because each page needs a fresh one.
//
//   const all = await fetchAll(() => supabase.from("exam_candidates")
//     .select("session_id, status").in("session_id", ids));
const PAGE = 1000;
async function fetchAll<T = Record<string, unknown>>(
  build: () => { range: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }> },
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build().range(from, from + PAGE - 1);
    if (error) throw error;
    if (!data?.length) break;
    out.push(...data);
    if (data.length < PAGE) break;
  }
  return out;
}

// `.in(...)` goes into the URL, so a list of a few thousand ids makes a
// request long enough to be refused. Splitting it is what lets a lookup cover
// everyone instead of being capped at an arbitrary number and losing the rest.
async function fetchAllIn<T = Record<string, unknown>>(
  values: string[],
  build: (slice: string[]) => PromiseLike<{ data: T[] | null; error: unknown }>,
  size = 200,
): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < values.length; i += size) {
    const { data, error } = await build(values.slice(i, i + size));
    if (error) throw error;
    if (data?.length) out.push(...data);
  }
  return out;
}

// Maps an incoming exam payload onto the exams table.
//
// The create-quiz form and the bulk importer send slightly different key names
// for the same settings (duration/time, published/publish, allowReview/
// allowQuizReview, showFeedback/showFeedbackForm). Earlier this route only read
// one spelling of each, so the time limit, publish flag, review flag and
// feedback flag were silently dropped on every quiz created through the form.
// Accept both spellings.
// exams.mode carries a CHECK constraint from the practice mode migration:
//   CHECK (mode IN ('exam', 'practice', 'both')) DEFAULT 'exam'
// Anything else is rejected outright, taking the whole insert with it.
const EXAM_MODES = ["exam", "practice", "both"];

function examRow(body: Record<string, unknown>) {
  const pick = (...keys: string[]) => {
    for (const k of keys) if (body[k] !== undefined && body[k] !== "") return body[k];
    return undefined;
  };

  const row: Record<string, unknown> = {
    title:               body.title,
    description:         body.description,
    grade:               body.grade || [],
    time:                pick("time", "timeLimit", "duration") ?? null,
    number_of_questions: pick("numberOfQuestions", "numQuestions") ?? null,
    image:               body.image,
    questions:           normalizeExamQuestions(body.questions),
    instructions:        body.instructions || [],
    featured:            body.featured || false,
    publish:             pick("publish", "published") || false,
    contest:             body.contest || false,
    allow_quiz_review:   pick("allowQuizReview", "allowReview") || false,
    display_scores:      body.displayScores ?? true,
    show_feedback_form:  pick("showFeedbackForm", "showFeedback") || false,
    shuffle_questions:   body.shuffleQuestions || false,
    // 0 means no limit, so it has to survive. `|| 1` turned every
    // deliberately uncapped assessment back into a one-attempt one.
    attempts_allowed:    body.attemptsAllowed ?? 1,
    level:               body.level,
    difficulty:          body.difficulty,
    instructor:          body.instructor,
    program:             body.program,
    tags:                body.tags || [],
  };

  // Only set mode when the caller gave one the constraint accepts. Otherwise
  // omit the column entirely and let the database default of 'exam' stand,
  // rather than inventing a value and having the insert rejected.
  const mode = pick("mode", "examMode");
  if (typeof mode === "string" && EXAM_MODES.includes(mode)) row.mode = mode;

  return row;
}

// ── Authentication ─────────────────────────────────────────────────────────
//
// Every route below reaches the database with the service role key, so an
// unauthenticated call here is a full compromise. The guard runs before any
// handler and rejects anything without a token this server signed.
//
// Only the login route is public, for the obvious reason.
// certificate-pdf is public because the student downloading it has no admin
// session. It is protected by an unguessable download key instead.
const PUBLIC_ROUTES = new Set(["admin-login", "certificate-pdf"]);

function unauthorized() {
  return NextResponse.json({ error: "Your session has expired. Sign in again." }, { status: 401 });
}

// Returns null when the request may proceed, or a 401 response to return.
function guard(req: NextRequest, p0: string) {
  if (PUBLIC_ROUTES.has(p0)) return null;
  return verifyToken(bearerFrom(req)) ? null : unauthorized();
}

// Who is performing an admin action. Read from the verified token rather than
// from a field the page could set, so one admin cannot attribute an action to
// another. Reaching this means guard() already passed.
function actorFrom(req: NextRequest): string {
  return verifyToken(bearerFrom(req))?.email || "unknown";
}

// Columns added to `exams` after the original MongoDB import. An install that
// has not run every migration will not have them, and Postgres then rejects the
// whole insert with 42703 (undefined_column) rather than ignoring the extra
// field. Losing a 40 question import over one absent column is a bad trade, so
// drop the offending column and try again, then report what was skipped.
const OPTIONAL_EXAM_COLUMNS = ["instructions", "mode"];

async function insertExamRow(row: Record<string, unknown>) {
  const attempt: Record<string, unknown> = { ...row };
  const dropped: string[] = [];

  for (let i = 0; i <= OPTIONAL_EXAM_COLUMNS.length; i++) {
    const { data, error } = await supabase.from("exams").insert(attempt).select().single();
    if (!error) return { data, dropped, error: null as null | { message: string } };
    if (error.code !== "42703") return { data: null, dropped, error };

    const missing = OPTIONAL_EXAM_COLUMNS.find(
      (c) => c in attempt && error.message.includes(c)
    );
    if (!missing) return { data: null, dropped, error };

    delete attempt[missing];
    dropped.push(missing);
  }

  return { data: null, dropped, error: { message: "Could not save the assessment." } };
}

// ── Marketplace ────────────────────────────────────────────────────────────
//
// Shop rows are returned raw rather than through cam(). cam() recurses into
// nested objects, which is how certificate snapshots ended up with their
// fields silently renamed underneath the code reading them. Products, orders
// and entitlements all use the database's own snake_case here, end to end, so
// there is nothing to translate and nothing to get wrong.

const PRODUCT_FIELDS = [
  "sku", "title", "subtitle", "description", "kind",
  "links_to_type", "links_to_id", "price", "compare_at", "currency",
  "cover_image_url", "stock", "requires_shipping",
  "category", "subject", "grades", "tags", "author",
  "featured", "status", "sort_order",
] as const;

/** Only known columns, so an unexpected key from the browser cannot reach the table. */
function productRow(body: Record<string, unknown>) {
  const row: Record<string, unknown> = {};
  for (const f of PRODUCT_FIELDS) {
    if (body[f] !== undefined) row[f] = body[f];
  }
  // Numbers arrive from text inputs as strings
  for (const n of ["price", "compare_at", "stock"] as const) {
    if (row[n] !== undefined) {
      row[n] = row[n] === "" || row[n] === null ? null : Number(row[n]);
    }
  }
  if (row.price === null) row.price = 0;
  // An empty string on a uuid column raises rather than reading as null
  if (row.links_to_id === "")   row.links_to_id = null;
  if (row.links_to_type === "") row.links_to_type = null;
  if (row.sku === "")           row.sku = null;
  return row;
}

// ── Router ─────────────────────────────────────────────────────────────────

export async function GET(req: NextRequest, { params }: { params: Promise<{ slug: string[] }> }) {
  const { slug } = await params;
  const [p0, p1, p2] = slug;
  const denied = guard(req, p0);
  if (denied) return denied;
  const url = req.nextUrl;

  // GET /dashboard-stats — counts + chart data without fetching all rows
  if (p0 === "dashboard-stats") {
    const now  = new Date();
    const year = now.getUTCFullYear();
    const currentMonth = now.getUTCMonth();
    // Use UTC month start to match UTC-based bucketing below
    const monthStart = new Date(Date.UTC(year, currentMonth, 1)).toISOString();

    // Build UTC month boundaries for the current year (12 months)
    const monthRanges = Array.from({ length: 12 }, (_, m) => ({
      start: new Date(Date.UTC(year, m, 1)).toISOString(),
      end:   new Date(Date.UTC(year, m + 1, 1)).toISOString(),
    }));

    const [
      { count: totalUsers },
      { count: newUsers },
      { count: totalCompetitions },
      { count: totalCourses },
      { count: totalExams },
      { count: contestExams },
      { data: recentRaw },
      { count: totalActiveUsers },
      ...monthlyResults
    ] = await Promise.all([
      supabase.from("users").select("*", { count: "exact", head: true }),
      supabase.from("users").select("*", { count: "exact", head: true }).gte("created_at", monthStart),
      supabase.from("competitions").select("*", { count: "exact", head: true }),
      supabase.from("courses").select("*", { count: "exact", head: true }),
      supabase.from("exams").select("*", { count: "exact", head: true }),
      supabase.from("exams").select("*", { count: "exact", head: true }).eq("contest", true),
      supabase.from("users").select("first_name,last_name,email,created_at").order("created_at", { ascending: false }).limit(6),
      supabase.from("quiz_reviews").select("*", { count: "exact", head: true }),
      // 12 registration counts + 12 quiz activity counts + 12 course activity counts = 36 parallel queries
      ...monthRanges.map(({ start, end }) =>
        supabase.from("users").select("*", { count: "exact", head: true }).gte("created_at", start).lt("created_at", end)
      ),
      ...monthRanges.map(({ start, end }) =>
        supabase.from("quiz_reviews").select("*", { count: "exact", head: true }).gte("created_at", start).lt("created_at", end)
      ),
      ...monthRanges.map(({ start, end }) =>
        supabase.from("course_progress").select("*", { count: "exact", head: true }).gte("created_at", start).lt("created_at", end)
      ),
    ]);

    // monthlyResults: [reg0..reg11, quiz0..quiz11, course0..course11]
    const monthBuckets = Array.from({ length: 12 }, (_, i) => ({
      month: i,
      count: (monthlyResults[i] as { count: number | null }).count ?? 0,
    }));
    const monthlyActive = Array.from({ length: 12 }, (_, i) => ({
      month: i,
      // quiz + course counts (not deduplicated across tables, but good enough for trend display)
      count: ((monthlyResults[12 + i] as { count: number | null }).count ?? 0) +
             ((monthlyResults[24 + i] as { count: number | null }).count ?? 0),
    }));

    return ok({
      totalUsers, newUsers, totalCompetitions, totalCourses, totalExams, contestExams,
      totalActiveUsers: totalActiveUsers ?? 0,
      recentUsers: (recentRaw ?? []).map((u) => ({
        firstName: u.first_name, lastName: u.last_name, email: u.email, createdAt: u.created_at,
      })),
      monthlyRegistrations: monthBuckets,
      monthlyActive,
    });
  }

  // GET /all-users  (supports ?page=0&limit=100&q=&category=&gender=&grade=&purpose=)
  if (p0 === "all-users") {
    const url = new URL(req.url);
    const page     = parseInt(url.searchParams.get("page")  || "0");
    const limit    = parseInt(url.searchParams.get("limit") || "100");
    const q        = url.searchParams.get("q")?.trim() || "";
    const category = url.searchParams.get("category") || "";
    const gender   = url.searchParams.get("gender")   || "";
    const grade    = url.searchParams.get("grade")    || "";
    const purpose  = url.searchParams.get("purpose")  || "";

    let query = supabase.from("users").select("*", { count: "exact" }).order("created_at", { ascending: false });

    if (q)        query = query.or(`first_name.ilike.%${q}%,last_name.ilike.%${q}%,email.ilike.%${q}%`);
    if (category) query = query.ilike("category", category);
    if (gender)   query = query.ilike("gender", gender);
    // grade is an integer now, so ilike would error outright. A filter we
    // cannot parse matches nothing rather than everything.
    if (grade)    query = query.eq("grade", parseGrade(grade) ?? -1);
    if (purpose)  query = query.contains("purpose_of_registration", [purpose]);

    const from = page * limit;
    const { data, count, error } = await query.range(from, from + limit - 1);
    if (error) return err(error.message);
    return ok({ users: rows(data), total: count ?? 0, page, limit });
  }

  // GET /all-exams-admin
  if (p0 === "all-exams-admin") {
    const { data } = await supabase.from("exams").select("*").order("created_at", { ascending: false }).range(0, 4999);
    return ok({ exams: rows(data), allExaminations: rows(data) });
  }

  // GET /all-exams/:id
  if (p0 === "all-exams" && p1) {
    const { data } = await supabase.from("exams").select("*").or(`id.eq.${p1},mongo_id.eq.${p1}`).single();
    return NextResponse.json({ exam: data ? cam(data) : null }, {
      headers: { "Cache-Control": "no-store, no-cache, must-revalidate" },
    });
  }

  // GET /all-courses-admin-info
  if (p0 === "all-courses-admin-info") {
    const { data } = await supabase.from("courses").select("*").order("created_at", { ascending: false });
    return ok({ courses: rows(data) });
  }

  // GET /course/:id — single course with steps for the learning path
  if (p0 === "course" && p1) {
    const { data } = await supabase.from("courses").select("*").or(`id.eq.${p1},mongo_id.eq.${p1}`).maybeSingle();
    return ok({ course: data ? cam(data) : null });
  }

  // GET /course-step-options — exams, contest exams, flashcard groups for step builder
  if (p0 === "course-step-options") {
    const [examsRes, contestsRes, fcRes] = await Promise.all([
      supabase.from("exams").select("id, title, mode, number_of_questions, time").order("title"),
      supabase.from("exams").select("id, title, number_of_questions").eq("contest", true).order("title"),
      supabase.from("flashcards").select("id, subject, grade, track_id").order("subject"),
    ]);
    // Group flashcards by subject|grade key
    const fcMap = new Map<string, { subject: string; grade: string; trackId: string; count: number }>();
    for (const fc of (fcRes.data ?? [])) {
      const key = `${fc.subject || ""}|${fc.grade || ""}`;
      if (!fcMap.has(key)) fcMap.set(key, { subject: fc.subject || "Flash Cards", grade: fc.grade || "", trackId: fc.track_id || "", count: 0 });
      fcMap.get(key)!.count++;
    }
    return ok({
      exams: rows(examsRes.data),
      contests: rows(contestsRes.data),
      flashcardGroups: [...fcMap.entries()].map(([key, v]) => ({ id: key, ...v })),
    });
  }

  // GET /all-tracks
  if (p0 === "all-tracks") {
    const { data } = await supabase.from("tracks").select("*").order("sort_order", { ascending: true });
    return ok({ tracks: rows(data) });
  }

  // GET /trackable-items — every competition/course/exam/camp with the track ids it's tagged into
  if (p0 === "trackable-items") {
    const [comps, courses, exams, camps, trackItems] = await Promise.all([
      supabase.from("competitions").select("id, name").order("name"),
      supabase.from("courses").select("id, title").order("title"),
      supabase.from("exams").select("id, title").order("title"),
      supabase.from("camps").select("id, name").order("name"),
      supabase.from("track_items").select("track_id, item_type, item_id"),
    ]);

    const ti = trackItems.data ?? [];
    const tagsFor = (type: string, id: string) =>
      ti.filter((t) => t.item_type === type && t.item_id === id).map((t) => t.track_id);

    const items = [
      ...(comps.data ?? []).map((c) => ({ id: c.id, type: "competition", label: c.name, trackIds: tagsFor("competition", c.id) })),
      ...(courses.data ?? []).map((c) => ({ id: c.id, type: "course", label: c.title, trackIds: tagsFor("course", c.id) })),
      ...(exams.data ?? []).map((e) => ({ id: e.id, type: "exam", label: e.title, trackIds: tagsFor("exam", e.id) })),
      ...(camps.data ?? []).map((c) => ({ id: c.id, type: "camp", label: c.name, trackIds: tagsFor("camp", c.id) })),
    ];

    return ok({ items });
  }

  // GET /track-analytics — how many users picked each track, how many registered per camp
  if (p0 === "track-analytics") {
    const [tracksRes, userTracksRes, campsRes, campRegsRes] = await Promise.all([
      supabase.from("tracks").select("id, name").order("sort_order", { ascending: true }),
      supabase.from("user_tracks").select("track_id"),
      supabase.from("camps").select("id, name"),
      supabase.from("camp_registrations").select("camp_id, status"),
    ]);

    const userTracks = userTracksRes.data ?? [];
    const trackCounts = (tracksRes.data ?? []).map((t) => ({
      id: t.id,
      name: t.name,
      userCount: userTracks.filter((ut) => ut.track_id === t.id).length,
    }));

    const campRegs = campRegsRes.data ?? [];
    const campCounts = (campsRes.data ?? []).map((c) => ({
      id: c.id,
      name: c.name,
      registeredCount: campRegs.filter((r) => r.camp_id === c.id && r.status !== "cancelled").length,
    }));

    return ok({ trackCounts, campCounts });
  }

  // GET /all-camps — every camp, published or draft (admin needs to see both)
  if (p0 === "all-camps") {
    const { data } = await supabase.from("camps").select("*").order("start_date", { ascending: true });
    return ok({ camps: rows(data) });
  }

  // GET /all-competitions
  if (p0 === "all-competitions") {
    const { data } = await supabase.from("competitions").select("*").order("created_at", { ascending: false });
    const r = rows(data);
    return ok({ programs: r, AllCompetitions: r, allCompetitions: r, competitions: r });
  }

  // GET /all-announcements
  if (p0 === "all-announcements") {
    const { data } = await supabase.from("announcements").select("*").order("is_pinned", { ascending: false }).order("created_at", { ascending: false });
    return ok({ announcements: rows(data) });
  }

  // GET /user-announcements?userId=xxx
  if (p0 === "user-announcements") {
    const userId = new URL(req.url).searchParams.get("userId");
    if (!userId) return ok({ announcements: [] });

    // Fetch user grade and track memberships in parallel
    const [userRes, tracksRes, dismissedRes] = await Promise.all([
      supabase.from("users").select("grade").eq("id", userId).single(),
      supabase.from("user_tracks").select("track_id").eq("user_id", userId),
      supabase.from("user_announcement_dismissals").select("announcement_id").eq("user_id", userId),
    ]);

    // Mirrors getAnnouncementsForUser in the student app. Comparing the raw
    // stored string meant only a user stored as "7".."12" ever matched.
    const userGrade = parseGrade(userRes.data?.grade);
    const trackIds: string[] = (tracksRes.data || []).map((t: { track_id: string }) => t.track_id);
    const dismissedIds = new Set((dismissedRes.data || []).map((d: { announcement_id: string }) => d.announcement_id));

    const now = new Date().toISOString();
    const { data: all } = await supabase
      .from("announcements")
      .select("*")
      .eq("is_published", true)
      .or(`expires_at.is.null,expires_at.gt.${now}`)
      .order("is_pinned", { ascending: false })
      .order("created_at", { ascending: false });

    const filtered = (all || []).filter((a: Record<string, unknown>) => {
      if (dismissedIds.has(a.id as string)) return false;
      if (!matchesGrade(userGrade, a.target_grades)) return false;
      const tracks = (a.target_tracks as string[]) || [];
      if (tracks.length > 0 && !tracks.some((t) => trackIds.includes(t))) return false;
      return true;
    });

    return ok({ announcements: filtered.map(cam) });
  }

  // GET /exam-sessions — list of sittings with a live progress roll-up
  if (p0 === "exam-sessions") {
    const { error: expiryError } = await supabase.rpc("admin_finalize_expired_exams");
    if (expiryError) return err(expiryError.message);
    const { data: sessions } = await supabase
      .from("exam_sessions").select("*").order("created_at", { ascending: false });

    const ids = (sessions || []).map((s: { id: string }) => s.id);
    // Every candidate across every sitting, which is already past 1000 rows.
    // Unpaged, this read a prefix and the roll-up under-reported every busy
    // sitting on the list while the sitting's own page showed the true number.
    const cands = ids.length
      ? await fetchAll<{ session_id: string; status: string }>(
          () => supabase.from("exam_candidates").select("session_id, status").in("session_id", ids))
      : [];

    const roll: Record<string, Record<string, number>> = {};
    for (const c of cands) {
      roll[c.session_id] ??= { total: 0, pending: 0, in_progress: 0, submitted: 0, disqualified: 0 };
      roll[c.session_id].total++;
      roll[c.session_id][c.status] = (roll[c.session_id][c.status] || 0) + 1;
    }

    return ok({
      sessions: (sessions || []).map((s: Record<string, unknown>) => ({
        ...cam(s),
        counts: roll[s.id as string] || { total: 0, pending: 0, in_progress: 0, submitted: 0, disqualified: 0 },
      })),
    });
  }

  // GET /exam-session/:id — full roster for the monitoring board
  if (p0 === "exam-session" && p1) {
    const { error: expiryError } = await supabase.rpc("admin_finalize_expired_exams", { p_session_id: p1 });
    if (expiryError) return err(expiryError.message);
    const { data: session, error } = await supabase
      .from("exam_sessions").select("*").eq("id", p1).single();
    if (error) return err(error.message);

    // The roster, the stat tiles and the Export are all built from this, so a
    // sitting of more than 1000 would quietly lose the tail of its register.
    const candidates = await fetchAll(
      () => supabase.from("exam_candidates").select("*").eq("session_id", p1).order("full_name"));

    return ok({ session: cam(session), candidates: rows(candidates) });
  }

  // GET /certificate-pdf/:downloadKey — public, this is the student's download.
  //
  // Keyed by the random download_key rather than the serial. Serials are
  // sequential and quotable by design, so hanging the PDF off one would let
  // anybody walk the range and collect other people's certificates.
  if (p0 === "certificate-pdf" && p1) {
    const { data: cert } = await supabase
      .from("certificates").select("*").eq("download_key", p1).maybeSingle();

    if (!cert) return err("That certificate link is not valid.", 404);
    if (cert.revoked_at) return err("This certificate has been withdrawn.", 410);

    const { data: tpl } = await supabase
      .from("certificate_templates").select("*").eq("id", cert.template_id).maybeSingle();
    if (!tpl) return err("The design for this certificate is missing.", 404);

    const bytes = await renderCertificate({
      fields: tpl.fields || [],
      backgroundUrl: tpl.background_url,
      orientation: tpl.orientation,
      snapshot: cert.snapshot || {},
      verifyUrl: `${STUDENT_SITE}/verify/${cert.serial}`,
    });

    const who = String(cert.snapshot?.candidate_name || "certificate")
      .replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");

    return new NextResponse(Buffer.from(bytes), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${who}-${cert.serial}.pdf"`,
        "Cache-Control": "private, max-age=300",
      },
    });
  }

  // GET /homepage — every section, live content and any unpublished draft
  if (p0 === "homepage") {
    const { data, error } = await supabase
      .from("homepage_sections").select("*").order("sort_order", { ascending: true });
    if (error) return err(error.message);

    // Raw, not through cam(). These rows are jsonb the homepage reads by its
    // own key names; camelCasing them would rename hero.primaryTarget's
    // siblings and quietly detach the page from its content.
    return ok({
      sections: data || [],
      hasDraft: (data || []).some((r: { draft: unknown }) => r.draft !== null),
    });
  }

  // GET /shop-products — the catalogue, with the download file attached and
  // how many of each have actually sold
  if (p0 === "shop-products") {
    const { data: products, error } = await supabase
      .from("marketplace_products").select("*")
      .order("created_at", { ascending: false });
    if (error) return err(error.message);

    const ids = (products || []).map((p: { id: string }) => p.id);
    const [{ data: files }, { data: sold }] = await Promise.all([
      ids.length ? supabase.from("product_files").select("*").in("product_id", ids)
                 : Promise.resolve({ data: [] }),
      ids.length ? supabase.from("order_items").select("product_id, quantity").in("product_id", ids)
                 : Promise.resolve({ data: [] }),
    ]);

    const fileBy = Object.fromEntries(
      (files || []).map((f: { product_id: string }) => [f.product_id, f])
    );
    const soldBy: Record<string, number> = {};
    for (const r of (sold || []) as { product_id: string; quantity: number }[]) {
      soldBy[r.product_id] = (soldBy[r.product_id] || 0) + (r.quantity || 1);
    }

    return ok({
      products: (products || []).map((p: { id: string }) => ({
        ...p,
        file: fileBy[p.id] || null,
        sold: soldBy[p.id] || 0,
      })),
    });
  }

  // GET /shop-linkables — courses and assessments that can be put on sale.
  // Anything already listed is excluded, so the picker cannot create a second
  // shopfront for the same course.
  if (p0 === "shop-linkables") {
    const [{ data: listed }, { data: courses }, { data: exams }] = await Promise.all([
      supabase.from("marketplace_products").select("links_to_type, links_to_id")
        .not("links_to_id", "is", null),
      supabase.from("courses").select("id, title, cost, thumbnail, publish"),
      supabase.from("exams").select("id, title, image, publish, contest"),
    ]);

    const taken = new Set(
      (listed || []).map((l: { links_to_type: string; links_to_id: string }) =>
        `${l.links_to_type}:${l.links_to_id}`)
    );

    return ok({
      courses: (courses || []).filter((c: { id: string }) => !taken.has(`course:${c.id}`)),
      assessments: (exams || []).filter((e: { id: string }) => !taken.has(`assessment:${e.id}`)),
    });
  }

  // GET /shop-orders — every order with its lines and who placed it
  if (p0 === "shop-orders") {
    const { data: orders, error } = await supabase
      .from("orders").select("*, order_items(*)")
      .order("created_at", { ascending: false }).limit(500);
    if (error) return err(error.message);

    const userIds = [...new Set((orders || []).map((o: { user_id: string }) => o.user_id))];
    const { data: people } = userIds.length
      ? await supabase.from("users")
          .select("id, first_name, last_name, email, mobile_number, grade")
          .in("id", userIds)
      : { data: [] };

    const byId = Object.fromEntries((people || []).map((u: { id: string }) => [u.id, u]));

    return ok({
      orders: (orders || []).map((o: { user_id: string }) => ({
        ...o,
        buyer: byId[o.user_id] || null,
      })),
    });
  }

  // GET /registration-forms
  if (p0 === "registration-forms") {
    const { data: forms } = await supabase
      .from("registration_forms").select("*").order("created_at", { ascending: false });

    const ids = (forms || []).map((f: { id: string }) => f.id);
    const { data: regs } = ids.length
      ? await supabase.from("registrations").select("form_id, status").in("form_id", ids)
      : { data: [] };

    const roll: Record<string, Record<string, number>> = {};
    for (const r of (regs || []) as { form_id: string; status: string }[]) {
      roll[r.form_id] ??= { total: 0 };
      roll[r.form_id].total++;
      roll[r.form_id][r.status] = (roll[r.form_id][r.status] || 0) + 1;
    }

    return ok({
      forms: (forms || []).map((f: Record<string, unknown>) => ({
        ...cam(f),
        counts: roll[f.id as string] || { total: 0 },
      })),
    });
  }

  // GET /registration-form/:id
  if (p0 === "registration-form" && p1) {
    const { data, error } = await supabase
      .from("registration_forms").select("*").eq("id", p1).single();
    if (error) return err(error.message);
    return ok({ form: cam(data) });
  }

  // GET /registration-submissions/:formId — the review queue, with each
  // submitter's profile attached so the list is readable without a join per row
  if (p0 === "registration-submissions" && p1) {
    const { data: regs } = await supabase
      .from("registrations").select("*").eq("form_id", p1)
      .order("submitted_at", { ascending: false, nullsFirst: false });

    const userIds = [...new Set((regs || []).map((r: { user_id: string }) => r.user_id))];
    const { data: people } = userIds.length
      ? await supabase.from("users")
          .select("id, first_name, last_name, email, mobile_number, school_name, grade")
          .in("id", userIds)
      : { data: [] };

    const byId = Object.fromEntries((people || []).map((u: { id: string }) => [u.id, u]));

    return ok({
      submissions: (regs || []).map((r: Record<string, unknown>) => {
        // A guest's claim token is their credential for that registration.
        // The admin never needs it, and select("*") would otherwise put it in
        // the browser and in any export taken from this list.
        const { claim_token: _omit, ...safe } = r;
        return {
          ...cam(safe),
          user: byId[r.user_id as string] ? cam(byId[r.user_id as string]) : null,
        };
      }),
    });
  }

  // GET /registration-analytics/:formId
  //
  // Aggregated here rather than in the browser, so the page stays fast when a
  // popular programme has thousands of entries.
  if (p0 === "registration-analytics" && p1) {
    const { data: form } = await supabase
      .from("registration_forms").select("fields, capacity, title").eq("id", p1).single();

    const { data: regs } = await supabase
      .from("registrations").select("user_id, status, payment_status, answers, submitted_at, created_at")
      .eq("form_id", p1);

    const rows = (regs || []) as {
      user_id: string; status: string; payment_status: string;
      answers: Record<string, unknown>; submitted_at?: string; created_at: string;
    }[];

    const count = (pred: (r: typeof rows[number]) => boolean) => rows.filter(pred).length;

    // The funnel. Started means they opened it and something was saved; the
    // gap between started and submitted is the number that matters.
    const funnel = {
      started:   rows.length,
      submitted: count((r) => r.status !== "draft"),
      accepted:  count((r) => r.status === "accepted"),
      waitlisted:count((r) => r.status === "waitlisted"),
      rejected:  count((r) => r.status === "rejected"),
      paid:      count((r) => r.payment_status === "paid"),
      paymentDue:count((r) => r.payment_status === "pending"),
    };

    // Which question loses people. Measured over abandoned drafts only:
    // a field left blank by someone who never finished is a candidate for
    // being the reason they stopped.
    const drafts = rows.filter((r) => r.status === "draft");
    const fields = (form?.fields || []) as { key: string; label: string; type: string }[];
    const dropOff = fields
      .filter((f) => f.type !== "section" && f.type !== "info")
      .map((f) => {
        const blank = drafts.filter((d) => {
          const v = d.answers?.[f.key];
          return v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
        }).length;
        return {
          key: f.key, label: f.label, blank,
          rate: drafts.length ? Math.round((blank / drafts.length) * 100) : 0,
        };
      })
      .sort((a, b) => b.blank - a.blank);

    // Reach, from the profile rather than the answers, so it works even when a
    // form does not ask for school or grade
    const userIds = [...new Set(rows.map((r) => r.user_id))];
    const { data: people } = userIds.length
      ? await supabase.from("users").select("id, school_name, grade, gender, country").in("id", userIds)
      : { data: [] };

    const tally = (key: string) => {
      const acc: Record<string, number> = {};
      for (const u of (people || []) as Record<string, string>[]) {
        const v = String(u[key] || "").trim() || "Not given";
        acc[v] = (acc[v] || 0) + 1;
      }
      return Object.entries(acc).sort((a, b) => b[1] - a[1]).map(([label, n]) => ({ label, n }));
    };

    // Repeat participation across every programme, which is the health signal
    // that was unrecoverable when this lived in separate spreadsheets
    const { data: allRegs } = userIds.length
      ? await supabase.from("registrations").select("user_id, form_id").in("user_id", userIds)
      : { data: [] };

    const formsPerUser: Record<string, Set<string>> = {};
    for (const r of (allRegs || []) as { user_id: string; form_id: string }[]) {
      (formsPerUser[r.user_id] ??= new Set()).add(r.form_id);
    }
    const returning = Object.values(formsPerUser).filter((s) => s.size > 1).length;

    return ok({
      title: form?.title || "",
      capacity: form?.capacity ?? null,
      funnel,
      dropOff,
      schools: tally("school_name").slice(0, 12),
      grades:  tally("grade"),
      genders: tally("gender"),
      repeat: { returning, total: userIds.length },
    });
  }

  // GET /certificate-templates
  if (p0 === "certificate-templates") {
    const { data } = await supabase
      .from("certificate_templates").select("*").order("created_at", { ascending: false });
    return ok({ templates: rows(data) });
  }

  // GET /session-certificates/:sessionId
  if (p0 === "session-certificates" && p1) {
    const { data } = await supabase
      .from("certificates").select("*").eq("session_id", p1).order("issued_at", { ascending: false });
    return ok({ certificates: rows(data) });
  }

  // GET /certificate-entitlements/:sessionId — explicit payment/approval
  // decisions. Candidates without a row are pending when the sitting requires
  // one, and not-required for free or bundled certificates.
  if (p0 === "certificate-entitlements" && p1) {
    const data = await fetchAll(() => supabase
      .from("exam_certificate_entitlements")
      .select("*")
      .eq("session_id", p1)
      .order("updated_at", { ascending: false }));
    return ok({ entitlements: rows(data) });
  }

  // GET /exam-transcript/:candidateId — everything needed to settle a challenge
  if (p0 === "exam-transcript" && p1) {
    const { data, error } = await supabase.rpc("admin_get_transcript", { p_candidate_id: p1 });
    if (error) return err(error.message);
    return ok(data);
  }

  // GET /exam-audit/:sessionId — admin action history plus chain integrity
  if (p0 === "exam-audit" && p1) {
    const { data: entries } = await supabase
      .from("exam_audit_log").select("*").eq("session_id", p1).order("id", { ascending: false });

    const { data: chain } = await supabase.rpc("admin_verify_audit_chain");

    return ok({ entries: rows(entries), chain });
  }

  // GET /exam-session-events/:sessionId — every monitoring event in the sitting
  if (p0 === "exam-session-events" && p1) {
    const cands = await fetchAll<{ id: string; full_name: string }>(
      () => supabase.from("exam_candidates").select("id, full_name").eq("session_id", p1));

    const ids = cands.map((c) => c.id);
    const nameById = Object.fromEntries(cands.map((c) => [c.id, c.full_name]));

    // exam_events has no session column, so the only way in is by candidate.
    // A thousand ids in one `.in(...)` is a 37KB URL and gets refused, so the
    // lookup is chunked. Each chunk returns its own 500 newest, and the real
    // 500 newest are a subset of that union, so sorting and cutting after the
    // merge gives the same answer a single query would have.
    const EVENT_CAP = 500;
    const collected = await fetchAllIn<Record<string, unknown>>(ids, (slice) =>
      supabase.from("exam_events").select("*").in("candidate_id", slice)
        .order("created_at", { ascending: false }).limit(EVENT_CAP));

    const events = collected
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, EVENT_CAP);

    return ok({
      events: events.map((e) => ({
        ...cam(e),
        candidateName: nameById[e.candidate_id as string] || "Unknown",
      })),
    });
  }

  // GET /announcement-content-options
  if (p0 === "announcement-content-options") {
    const [examsRes, contestsRes, coursesRes, tracksRes] = await Promise.all([
      // Older rows have contest NULL rather than false, and .eq("contest", false)
      // would hide every one of them from the picker.
      supabase.from("exams").select("id, title, number_of_questions").or("contest.is.null,contest.eq.false").order("title"),
      supabase.from("exams").select("id, title, number_of_questions").eq("contest", true).order("title"),
      supabase.from("courses").select("id, title").order("title"),
      supabase.from("tracks").select("id, name, slug").order("name"),
    ]);
    return ok({
      exams: rows(examsRes.data),
      contests: rows(contestsRes.data),
      courses: rows(coursesRes.data),
      tracks: rows(tracksRes.data),
    });
  }

  // GET /all-badges
  if (p0 === "all-badges") {
    const { data } = await supabase.from("badges").select("*").order("created_at", { ascending: false });
    return ok({ badges: rows(data) });
  }

  // GET /all-groups
  if (p0 === "all-groups") {
    const { data } = await supabase.from("groups").select("*").order("created_at", { ascending: false });
    const r = rows(data);
    return ok({ groups: r, allGroups: r });
  }

  // GET /all-interest
  if (p0 === "all-interest") {
    const { data } = await supabase.from("interests").select("*").order("name");
    const r = rows(data);
    return ok({ interests: r, allInterest: r });
  }

  // GET /all-flashcards — enriched with course title and track name
  if (p0 === "all-flashcards") {
    const { data } = await supabase.from("flashcards").select("*").order("created_at", { ascending: false });
    if (!data || data.length === 0) return ok({ flashcards: [], allFlashCards: [] });

    const courseIds = [...new Set(data.map((r: Record<string,unknown>) => r.course_id).filter(Boolean))] as string[];
    const trackIds  = [...new Set(data.map((r: Record<string,unknown>) => r.track_id).filter(Boolean))]  as string[];

    let cMap: Record<string, string> = {};
    let tMap: Record<string, string> = {};

    if (courseIds.length > 0) {
      const { data: coursesData } = await supabase.from("courses").select("mongo_id,title").in("mongo_id", courseIds);
      for (const c of (coursesData || [])) cMap[c.mongo_id] = c.title;
    }
    if (trackIds.length > 0) {
      const { data: tracksData } = await supabase.from("tracks").select("id,name").in("id", trackIds);
      for (const t of (tracksData || [])) tMap[t.id] = t.name;
    }

    const enriched = data.map((r: Record<string,unknown>) => ({
      ...(cam(r) as Record<string,unknown>),
      courseTitle: cMap[(r.course_id as string) || ""] || "",
      trackName:   tMap[(r.track_id  as string) || ""] || "",
    }));

    return ok({ flashcards: enriched, allFlashCards: enriched });
  }

  // GET /all-assessments  — paginated, enriched with student name
  if (p0 === "all-assessments") {
    const page = parseInt(url.searchParams.get("page") || "0");
    const limit = Math.min(parseInt(url.searchParams.get("limit") || "100"), 200);
    const from = page * limit;
    const { data, count } = await supabase.from("assessments").select("*", { count: "exact" })
      .order("created_at", { ascending: false }).range(from, from + limit - 1);

    if (!data || data.length === 0) return ok({ assessments: [], total: count ?? 0, page, limit });

    // Join users by mongo_id
    const userIds = [...new Set(data.map((r: Record<string,unknown>) => r.user_id).filter(Boolean))] as string[];
    let uMap: Record<string, { name: string; school: string }> = {};
    if (userIds.length > 0) {
      const { data: usersData } = await supabase
        .from("users").select("mongo_id,first_name,last_name,school").in("mongo_id", userIds);
      for (const u of (usersData || [])) {
        uMap[u.mongo_id] = { name: `${u.first_name || ""} ${u.last_name || ""}`.trim(), school: u.school || "" };
      }
    }

    const enriched = data.map((r: Record<string,unknown>) => {
      const base = cam(r) as Record<string,unknown>;
      const u = uMap[(r.user_id as string) || ""] || { name: "", school: "" };
      return { ...base, studentName: u.name, studentSchool: u.school };
    });

    return ok({ assessments: enriched, total: count ?? 0, page, limit });
  }

  // GET /all-timed-challenges  — enriched with the course or track it is
  // attached to, the same way flashcards are, so the list says who will
  // actually see it. The old fallback to the legacy per-question
  // timed_challenges table is gone: mixing two different models into one
  // list is how the two halves of this feature drifted apart.
  if (p0 === "all-timed-challenges") {
    const { data } = await supabase.from("timed_challenge_sets").select("*").order("created_at", { ascending: false });
    if (!data || data.length === 0) return ok({ timedChallenges: [], allTimedChallenges: [] });

    const courseIds = [...new Set(data.map((r: Record<string,unknown>) => r.course_id).filter(Boolean))] as string[];
    const trackIds  = [...new Set(data.map((r: Record<string,unknown>) => r.track_id).filter(Boolean))]  as string[];

    const cMap: Record<string, string> = {};
    const tMap: Record<string, string> = {};

    if (courseIds.length > 0) {
      const { data: coursesData } = await supabase.from("courses").select("mongo_id,title").in("mongo_id", courseIds);
      for (const c of (coursesData || [])) cMap[c.mongo_id] = c.title;
    }
    if (trackIds.length > 0) {
      const { data: tracksData } = await supabase.from("tracks").select("id,name").in("id", trackIds);
      for (const t of (tracksData || [])) tMap[t.id] = t.name;
    }

    const enriched = data.map((r: Record<string,unknown>) => ({
      ...(cam(r) as Record<string,unknown>),
      courseTitle: cMap[(r.course_id as string) || ""] || "",
      trackName:   tMap[(r.track_id  as string) || ""] || "",
    }));

    return ok({ timedChallenges: enriched, allTimedChallenges: enriched });
  }

  // GET /all-transactions
  if (p0 === "all-transactions") {
    const { data } = await supabase.from("transactions").select("*").order("created_at", { ascending: false });
    const r = rows(data);
    return ok({ transactions: r, allTransactions: r });
  }

  // GET /all-fedback  (note: typo preserved from original backend)
  if (p0 === "all-fedback") {
    const { data } = await supabase.from("feedbacks").select("*").order("created_at", { ascending: false }).range(0, 4999);
    const shaped = rows(data);
    return ok({ feedbacks: shaped, allFeedback: shaped });
  }

  // GET /all-pathways
  if (p0 === "all-pathways") {
    const { data } = await supabase.from("pathways").select("*").order("created_at", { ascending: false });
    const r = rows(data);
    return ok({ pathways: r, allPathways: r });
  }

  // GET /all-addons
  if (p0 === "all-addons") {
    const { data } = await supabase.from("addons").select("*").order("created_at", { ascending: false });
    const r = rows(data);
    return ok({ addons: r, allAddons: r });
  }

  // GET /all-enrollments — enriched with student name + course title
  if (p0 === "all-enrollments") {
    const page  = parseInt(url.searchParams.get("page")  || "0");
    const limit = Math.min(parseInt(url.searchParams.get("limit") || "100"), 200);
    const from  = page * limit;
    const courseFilter = url.searchParams.get("course") || "";

    let q = supabase.from("enrollments").select("*", { count: "exact" }).order("created_at", { ascending: false });
    if (courseFilter) q = q.eq("course_id", courseFilter);
    const { data, count } = await q.range(from, from + limit - 1);

    if (!data || data.length === 0) return ok({ enrollments: [], total: 0, page, limit });

    const userIds   = [...new Set(data.map((r: Record<string,unknown>) => r.user_id).filter(Boolean))]   as string[];
    const courseIds = [...new Set(data.map((r: Record<string,unknown>) => r.course_id).filter(Boolean))] as string[];

    const [usersRes, coursesRes] = await Promise.all([
      userIds.length   ? supabase.from("users").select("mongo_id,first_name,last_name,email,school").in("mongo_id", userIds.slice(0,500))   : Promise.resolve({ data: [] }),
      courseIds.length ? supabase.from("courses").select("mongo_id,title").in("mongo_id", courseIds.slice(0,500))                           : Promise.resolve({ data: [] }),
    ]);

    const uMap: Record<string,{ name: string; email: string; school: string }> = {};
    for (const u of (usersRes.data || [])) uMap[u.mongo_id] = { name: `${u.first_name||""} ${u.last_name||""}`.trim(), email: u.email||"", school: u.school||"" };
    const cMap: Record<string,string> = {};
    for (const c of (coursesRes.data || [])) cMap[c.mongo_id] = c.title;

    const enriched = data.map((r: Record<string,unknown>) => {
      const base = cam(r) as Record<string,unknown>;
      const u = uMap[(r.user_id as string)||""] || { name: "", email: "", school: "" };
      return { ...base, studentName: u.name, studentEmail: u.email, studentSchool: u.school, courseTitle: cMap[(r.course_id as string)||""] || "" };
    });

    return ok({ enrollments: enriched, total: count ?? 0, page, limit });
  }

  // GET /all-admins
  if (p0 === "all-admins") {
    const { data } = await supabase.from("admins").select("id,email,created_at,updated_at,mongo_id").order("created_at", { ascending: true });
    return ok({ admins: rows(data) });
  }

  // GET /all-course-reviews — enriched with student name and course title
  if (p0 === "all-course-reviews") {
    const { data } = await supabase.from("course_reviews").select("*").order("created_at", { ascending: false });
    if (!data || data.length === 0) return ok({ reviews: [], courseReviews: [] });

    // Join users (mongo_id → user_id)
    const userIds = [...new Set(data.map((r: Record<string,unknown>) => r.user_id).filter(Boolean))] as string[];
    const courseIds = [...new Set(data.map((r: Record<string,unknown>) => r.course_id).filter(Boolean))] as string[];

    const [usersRes, coursesRes] = await Promise.all([
      userIds.length ? supabase.from("users").select("mongo_id,first_name,last_name,school").in("mongo_id", userIds.slice(0, 500)) : Promise.resolve({ data: [] }),
      courseIds.length ? supabase.from("courses").select("mongo_id,title").in("mongo_id", courseIds.slice(0, 500)) : Promise.resolve({ data: [] }),
    ]);

    const uMap: Record<string, { name: string; school: string }> = {};
    for (const u of (usersRes.data || [])) {
      uMap[u.mongo_id] = { name: `${u.first_name || ""} ${u.last_name || ""}`.trim(), school: u.school || "" };
    }
    const cMap: Record<string, string> = {};
    for (const c of (coursesRes.data || [])) cMap[c.mongo_id] = c.title;

    const enriched = data.map((r: Record<string,unknown>) => {
      const base = cam(r) as Record<string,unknown>;
      const u = uMap[(r.user_id as string) || ""] || { name: "", school: "" };
      return { ...base, studentName: u.name, studentSchool: u.school, courseTitle: cMap[(r.course_id as string) || ""] || "" };
    });

    return ok({ reviews: enriched, courseReviews: enriched });
  }

  // GET /all-exam-scores  — joins exam title via exams.mongo_id = exam_scores.quiz_id
  if (p0 === "all-exam-scores") {
    const { data: scores } = await supabase.from("exam_scores").select("*").order("created_at", { ascending: false });
    if (!scores || scores.length === 0) return ok({ examScores: [], scores: [] });

    // Build exam title map keyed by mongo_id
    const quizIds = [...new Set(scores.map((s: Record<string,unknown>) => s.quiz_id).filter(Boolean))] as string[];
    let examTitleMap: Record<string, string> = {};
    if (quizIds.length > 0) {
      const { data: examsData } = await supabase
        .from("exams")
        .select("mongo_id,title")
        .in("mongo_id", quizIds);
      if (examsData) {
        for (const e of examsData) examTitleMap[e.mongo_id] = e.title;
      }
    }

    const enriched = scores.map((s: Record<string,unknown>) => ({
      ...cam(s) as Record<string,unknown>,
      examTitle: examTitleMap[(s.quiz_id as string) || ""] || "Unknown exam",
    }));

    return ok({ examScores: enriched, scores: enriched });
  }

  // GET /all-registrations/:id  (id = competition id or program name)
  if (p0 === "all-registrations" && p1) {
    const { data } = await supabase
      .from("program_registrations")
      .select("*")
      .or(`program.eq.${p1},mongo_id.eq.${p1}`)
      .order("created_at", { ascending: false });
    return ok({ registrations: rows(data) });
  }

  // GET /fetch-registered-programs/:title/paid  OR  /pending
  if (p0 === "fetch-registered-programs" && p1 && p2) {
    const title = decodeURIComponent(p1);
    const isPaid = p2 === "paid";
    const q = supabase
      .from("program_registrations")
      .select("*")
      .ilike("program", `%${title}%`);
    if (p2 === "paid") q.eq("status", "paid");
    if (p2 === "pending") q.not("status", "eq", "paid");
    const { data } = await q.order("created_at", { ascending: false });
    return ok({ registrations: rows(data ?? []), isPaid });
  }

  // GET /fetch-registered-programs/:title  (no paid/pending suffix)
  if (p0 === "fetch-registered-programs" && p1 && !p2) {
    const title = decodeURIComponent(p1);
    const { data } = await supabase
      .from("program_registrations")
      .select("*")
      .ilike("program", `%${title}%`)
      .order("created_at", { ascending: false });
    return ok({ registrations: rows(data ?? []) });
  }

  // GET /all-course-progress/:id  OR  /course-progress-all/:id
  // course_progress.course_id stores MongoDB ObjectId — bridge via courses.mongo_id
  if ((p0 === "all-course-progress" || p0 === "course-progress-all") && p1) {
    // Resolve mongo_id for the course
    const { data: courseRow } = await supabase
      .from("courses")
      .select("id,mongo_id")
      .or(`id.eq.${p1},mongo_id.eq.${p1}`)
      .maybeSingle();
    const courseMongoId = courseRow?.mongo_id || p1;

    const { data } = await supabase
      .from("course_progress")
      .select("*")
      .eq("course_id", courseMongoId)
      .order("updated_at", { ascending: false });

    if (!data || data.length === 0) return ok({ progress: [] });

    // Join users manually (no FK constraints in this schema)
    const userIds = [...new Set(data.map((r: Record<string,unknown>) => r.user_id).filter(Boolean))] as string[];
    let uMap: Record<string, { firstName: string; lastName: string; email: string; school: string }> = {};
    if (userIds.length > 0) {
      const { data: usersData } = await supabase
        .from("users")
        .select("mongo_id,first_name,last_name,email,school")
        .in("mongo_id", userIds.slice(0, 500));
      if (usersData) {
        for (const u of usersData) {
          uMap[u.mongo_id] = { firstName: u.first_name || "", lastName: u.last_name || "", email: u.email || "", school: u.school || "" };
        }
      }
    }

    type UEntry = { firstName: string; lastName: string; email: string; school: string };
    const shaped = data.map((row: Record<string,unknown>) => {
      const r = cam(row) as Record<string,unknown>;
      const u: UEntry = uMap[(row.user_id as string) || ""] || { firstName: "", lastName: "", email: "", school: "" };
      r.firstName = u.firstName;
      r.lastName = u.lastName;
      r.email = u.email;
      r.school = u.school;
      return r;
    });
    return ok({ progress: shaped });
  }

  // GET /channel-feed/:channelId
  if (p0 === "channel-feed" && p1) {
    const { data } = await supabase
      .from("messages")
      .select("*, users(first_name, last_name)")
      .eq("channel_id", p1)
      .order("created_at", { ascending: true });
    const shaped = (data ?? []).map((msg) => {
      const m = cam(msg as Record<string, unknown>);
      const u = msg.users as Record<string, unknown> | null;
      if (u) m.senderName = `${u.first_name ?? ""} ${u.last_name ?? ""}`.trim();
      return m;
    });
    return ok({ messages: shaped });
  }

  // GET /all-leaderboards — full leaderboards table enriched with user name and quiz title
  if (p0 === "all-leaderboards") {
    const { data } = await supabase
      .from("leaderboards")
      .select("*")
      .order("score", { ascending: false });
    if (!data || data.length === 0) return ok({ leaderboards: [] });

    const userIds  = [...new Set(data.map((r: Record<string,unknown>) => r.user_id).filter(Boolean))]  as string[];
    const courseIds = [...new Set(data.map((r: Record<string,unknown>) => r.course_id).filter(Boolean))] as string[];

    const [usersRes, examsRes] = await Promise.all([
      userIds.length  > 0 ? supabase.from("users").select("mongo_id,first_name,last_name,email,school").in("mongo_id", userIds.slice(0,500)) : Promise.resolve({ data: [] }),
      courseIds.length > 0 ? supabase.from("exams").select("mongo_id,title").in("mongo_id", courseIds.slice(0,500)) : Promise.resolve({ data: [] }),
    ]);

    const uMap: Record<string,{ name: string; email: string; school: string }> = {};
    for (const u of (usersRes.data || [])) {
      uMap[u.mongo_id] = { name: `${u.first_name || ""} ${u.last_name || ""}`.trim(), email: u.email || "", school: u.school || "" };
    }
    const eMap: Record<string,string> = {};
    for (const e of (examsRes.data || [])) eMap[e.mongo_id] = e.title;

    const enriched = data.map((r: Record<string,unknown>) => {
      const base = cam(r) as Record<string,unknown>;
      const u = uMap[(r.user_id as string) || ""] || { name: "", email: "", school: "" };
      return { ...base, studentName: u.name || (r.username as string) || "", email: u.email, school: u.school, quizTitle: eMap[(r.course_id as string) || ""] || "" };
    });
    return ok({ leaderboards: enriched });
  }

  // GET /fetch-contest-leaderboard/:id
  // leaderboards.course_id stores MongoDB ObjectId — bridge via exams.mongo_id
  if (p0 === "fetch-contest-leaderboard" && p1) {
    const { data: examRow } = await supabase
      .from("exams")
      .select("id,mongo_id")
      .or(`id.eq.${p1},mongo_id.eq.${p1}`)
      .maybeSingle();
    const mongoId = examRow?.mongo_id || p1;

    const { data } = await supabase
      .from("leaderboards")
      .select("*")
      .eq("course_id", mongoId)
      .order("score", { ascending: false });

    if (!data || data.length === 0) return ok({ leaderboard: [] });

    // Join users for name/email
    const userIds = [...new Set(data.map((r: Record<string,unknown>) => r.user_id).filter(Boolean))] as string[];
    let uMap: Record<string, { firstName: string; lastName: string; email: string }> = {};
    if (userIds.length > 0) {
      const { data: usersData } = await supabase
        .from("users")
        .select("mongo_id,first_name,last_name,email")
        .in("mongo_id", userIds.slice(0, 500));
      if (usersData) {
        for (const u of usersData) {
          uMap[u.mongo_id] = { firstName: u.first_name || "", lastName: u.last_name || "", email: u.email || "" };
        }
      }
    }

    type LBEntry = { firstName: string; lastName: string; email: string };
    const enriched = data.map((r: Record<string,unknown>) => {
      const base = cam(r) as Record<string,unknown>;
      const u: LBEntry = uMap[(r.user_id as string) || ""] || { firstName: "", lastName: "", email: "" };
      const name = (r.username as string) || (u.firstName ? `${u.firstName} ${u.lastName}`.trim() : "");
      return { ...base, name, email: u.email, correctAnswers: r.score, totalQuestions: null };
    });

    return ok({ leaderboard: enriched, results: enriched });
  }

  // GET /fetch-results/:id/:year
  // p1 = exam UUID, p2 = year (optional)
  // quiz_reviews.quiz_id stores the original MongoDB ObjectId, so we must bridge via exams.mongo_id
  if (p0 === "fetch-results" && p1) {
    // Step 1: resolve the exam's mongo_id so we can match quiz_reviews.quiz_id
    const { data: examRow } = await supabase
      .from("exams")
      .select("id,mongo_id")
      .or(`id.eq.${p1},mongo_id.eq.${p1}`)
      .maybeSingle();

    const mongoId = examRow?.mongo_id || p1; // fallback to p1 in case it's already a mongo id

    // Step 2: fetch quiz_reviews where quiz_id = mongoId (the MongoDB ObjectId)
    let qrQuery = supabase
      .from("quiz_reviews")
      .select("*")
      .eq("quiz_id", mongoId)
      .order("correct_answers", { ascending: false });

    if (p2) qrQuery = qrQuery.eq("year", p2);

    let { data: qrData } = await qrQuery;

    // If year filter returned nothing, fetch all for this quiz
    if (p2 && (!qrData || qrData.length === 0)) {
      const { data: all } = await supabase
        .from("quiz_reviews")
        .select("*")
        .eq("quiz_id", mongoId)
        .order("correct_answers", { ascending: false });
      qrData = all;
    }

    if (!qrData || qrData.length === 0) return ok({ results: [] });

    // Step 3: enrich with user data (school, email) by joining users.mongo_id = quiz_reviews.user_id
    const userMongoIds = [...new Set(qrData.map((r: Record<string,unknown>) => r.user_id).filter(Boolean))] as string[];
    let userMap: Record<string, { firstName: string; lastName: string; email: string; school: string }> = {};

    if (userMongoIds.length > 0) {
      // Was capped at 500 ids "for safety", which really meant everyone past
      // the 500th on a leaderboard lost their name and school with no sign
      // that anything had been left out. The biggest quiz is at 477 today.
      // Chunking covers all of them and keeps each URL short.
      type UserRow = { mongo_id: string; first_name?: string; last_name?: string; email?: string; school?: string };
      const usersData = await fetchAllIn<UserRow>(userMongoIds, (slice) =>
        supabase.from("users").select("mongo_id,first_name,last_name,email,school").in("mongo_id", slice));
      for (const u of usersData) {
        userMap[u.mongo_id] = {
          firstName: u.first_name || "",
          lastName: u.last_name || "",
          email: u.email || "",
          school: u.school || "",
        };
      }
    }

    // Step 4: merge and return
    // Priority: quiz_reviews own fields (school, email) > users table join
    type QREntry = { firstName: string; lastName: string; email: string; school: string };
    const enriched = qrData.map((r: Record<string,unknown>) => {
      const u: QREntry = userMap[(r.user_id as string) || ""] || { firstName: "", lastName: "", email: "", school: "" };
      const base = cam(r) as Record<string,unknown>;
      const fullName = (r.full_name as string) || (u.firstName ? `${u.firstName} ${u.lastName}`.trim() : "");
      // school and email: prefer value stored directly on quiz_review (from MongoDB), fall back to users join
      const school = (r.school as string) || u.school || "";
      const email  = (r.email  as string) || u.email  || "";
      return {
        ...base,
        name: fullName,
        email,
        school,
        grade: r.grade || "",
        correctAnswers: r.correct_answers ?? 0,
        totalQuestions: r.number_of_questions ?? 0,
      };
    });

    return ok({ results: enriched });
  }

  return err("Not found", 404);
}

// ── POST ───────────────────────────────────────────────────────────────────

export async function POST(req: NextRequest, { params }: { params: Promise<{ slug: string[] }> }) {
  const { slug } = await params;
  const [p0] = slug;
  const denied = guard(req, p0);
  if (denied) return denied;

  // upload-file uses multipart/form-data — must be handled BEFORE req.json() consumes the body stream
  if (p0 === "upload-file") {
    try {
      const formData = await req.formData();
      const file = formData.get("file") as File | null;
      if (!file) return err("No file provided");
      const ext = file.name.split(".").pop() || "bin";
      const path = `uploads/${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`;
      const buffer = Buffer.from(await file.arrayBuffer());
      const { error: upErr } = await supabase.storage
        .from("gifted-files")
        .upload(path, buffer, { contentType: file.type, upsert: false });

      if (upErr) {
        // Uploads run with the service role, which bypasses storage RLS. So a
        // failure here is almost always the bucket itself being absent rather
        // than a permission rule. Say so, instead of leaving someone hunting
        // through policies that were never the problem.
        if (/bucket not found|does not exist/i.test(upErr.message)) {
          return err(
            "The storage bucket \"gifted-files\" does not exist yet. " +
            "Run supabase/storage.sql, or create a public bucket with that name in the Supabase dashboard."
          );
        }
        return err(upErr.message);
      }
      const { data: urlData } = supabase.storage.from("gifted-files").getPublicUrl(path);
      return ok({ url: urlData.publicUrl, path });
    } catch (e) {
      return err(String(e));
    }
  }

  const body = await req.json().catch(() => ({}));

  // POST /create-product
  if (p0 === "create-product") {
    const row = productRow(body);
    if (!row.title) return err("Give the item a title.");

    const { data, error } = await supabase
      .from("marketplace_products").insert(row).select().single();
    if (error) return err(error.message);

    if (body.file_url) {
      const { error: fErr } = await supabase.from("product_files").upsert({
        product_id: data.id,
        file_url: body.file_url,
        file_name: body.file_name || null,
      });
      if (fErr) return err(`Saved, but the file did not attach: ${fErr.message}`);
    }
    return ok({ product: data });
  }

  // POST /list-in-shop — put an existing course or assessment on sale without
  // retyping any of it. This is what makes a paid course reachable from the
  // Learning Hub: without a listing there is nothing to add to a cart.
  if (p0 === "list-in-shop") {
    const { type, id, price } = body as { type: string; id: string; price: number };
    if (!["course", "assessment"].includes(type)) return err("That cannot be listed.");
    if (!id) return err("Nothing selected.");

    const source = type === "course"
      ? await supabase.from("courses").select("title, description, thumbnail, cost").eq("id", id).single()
      : await supabase.from("exams").select("title, description, image").eq("id", id).single();

    if (source.error) return err(source.error.message);
    const s = source.data as Record<string, unknown>;

    // A course already carries a price. Reuse it unless one was typed in,
    // scrubbed because that column has held "GHS 200" as well as 200.
    const existing = Number(String(s.cost ?? "").replace(/[^0-9.]/g, "")) || 0;

    const { data, error } = await supabase.from("marketplace_products").insert({
      title: s.title,
      description: s.description || null,
      cover_image_url: (s.thumbnail || s.image || null) as string | null,
      kind: type,
      links_to_type: type,
      links_to_id: id,
      price: Number.isFinite(Number(price)) && String(price ?? "").trim() !== ""
        ? Number(price)
        : existing,
      status: "draft",
    }).select().single();

    if (error) return err(error.message);
    return ok({ product: data });
  }

  // POST /admin-login
  if (p0 === "admin-login") {
    const { email, password } = body;
    if (!email || !password) return err("Email and password required");

    const { data: admin } = await supabase
      .from("admins")
      .select("*")
      .eq("email", email)
      .single();

    if (!admin) return ok({ success: false, message: "No admin account found for that email." });

    // Passwords in admins table may be plain text (from MongoDB) or bcrypt hash
    let match = false;
    if (admin.password) {
      if (admin.password.startsWith("$2")) {
        const bcrypt = await import("bcryptjs");
        match = await bcrypt.compare(password, admin.password);
      } else {
        match = admin.password === password;
      }
    }

    if (!match) return ok({ success: false, message: "Incorrect password." });

    // HMAC signed and time limited. Every other route verifies this before
    // touching the database.
    const token = issueToken(email);
    if (!token) {
      return err(
        "This server cannot sign you in because no session secret is configured. " +
        "Set ADMIN_TOKEN_SECRET in the site environment variables and redeploy.",
        500
      );
    }
    return ok({ success: true, token, admin: cam(admin) });
  }

  // POST /add-admin
  if (p0 === "add-admin") {
    const { email, password } = body;
    if (!email || !password) return err("Email and password required");
    const bcrypt = await import("bcryptjs");
    const hashed = await bcrypt.hash(password, 10);
    const { data, error } = await supabase.from("admins").insert({ email, password: hashed }).select().single();
    if (error) return err(error.message);
    return ok({ admin: cam(data) });
  }

  // POST /add-announcement
  if (p0 === "add-announcement") {
    const { data, error } = await supabase.from("announcements").insert({
      title: body.title,
      body: body.body,
      cta_label: body.ctaLabel,
      cta_link: body.ctaLink,
      target_audience: body.targetAudience || "All Users",
      publish_date: body.publishDate || null,
      is_published: body.isPublished || false,
      type: body.type || "general",
      content_id: body.contentId || null,
      target_grades: body.targetGrades || [],
      target_tracks: body.targetTracks || [],
      expires_at: body.expiresAt || null,
      is_pinned: body.isPinned || false,
    }).select().single();
    if (error) return err(error.message);
    return ok({ announcement: cam(data) });
  }

  // POST /add-registration-form
  if (p0 === "add-registration-form") {
    const { data, error } = await supabase.from("registration_forms").insert({
      title:              body.title || "Untitled registration",
      description:        body.description || null,
      program_type:       body.programType || "competition",
      program_id:         body.programId || null,
      program_title:      body.programTitle || null,
      fields:             body.fields || [],
      opens_at:           body.opensAt || null,
      closes_at:          body.closesAt || null,
      capacity:           body.capacity ?? null,
      waitlist_when_full: body.waitlistWhenFull ?? true,
      requires_payment:   body.requiresPayment || false,
      fee_amount:         body.feeAmount ?? null,
      fee_currency:       body.feeCurrency || "GHS",
      status:             body.status || "draft",
      confirmation_message: body.confirmationMessage || null,
      reference_prefix:   body.referencePrefix || null,
      slug:               body.slug || null,
      cover_image_url:    body.coverImageUrl || null,
      accent_color:       body.accentColor || "#103254",
      intro_heading:      body.introHeading || null,
      target_grades:      body.targetGrades || [],
    }).select().single();
    if (error) return err(error.message);
    return ok({ form: cam(data) });
  }

  // POST /registration-decision — accept, waitlist or reject, one or many
  if (p0 === "registration-decision") {
    const ids: string[] = Array.isArray(body.ids) ? body.ids : [];
    const allowed = ["under_review", "accepted", "waitlisted", "rejected", "withdrawn"];
    if (!ids.length) return err("No registrations selected.");
    if (!allowed.includes(body.status)) return err("That is not a valid decision.");

    const { error } = await supabase.from("registrations").update({
      status:        body.status,
      decided_at:    new Date().toISOString(),
      decided_by:    actorFrom(req),
      decision_note: body.note || null,
      updated_at:    new Date().toISOString(),
    }).in("id", ids);

    if (error) return err(error.message);
    return ok({ updated: ids.length });
  }

  // POST /record-payment — for fees that arrive by mobile money rather than card
  if (p0 === "record-payment") {
    const { error } = await supabase.rpc("admin_record_payment", {
      p_registration_id: body.registrationId,
      p_status: body.status,
      p_reference: body.reference || null,
      p_note: body.note || null,
      p_actor: actorFrom(req),
    });
    if (error) return err(error.message);
    return ok({ success: true });
  }

  // POST /import-registrations — bring a Google Form export across.
  //
  // Rows without email are saved as guests. Supplied emails are matched to accounts.
  // Anything unmatched is reported
  // rather than dropped, so a spreadsheet is never partially imported without
  // anyone knowing which lines went missing.
  if (p0 === "import-registrations") {
    const rows: Record<string, unknown>[] = Array.isArray(body.rows) ? body.rows : [];
    if (!body.formId) return err("No form given.");
    if (!rows.length) return err("Nothing to import.");
    if (rows.some((r) => !r || typeof r !== "object" || Array.isArray(r))) {
      return err("Each import row must contain registration details.");
    }

    const emails = rows.map((r) => String(r.__email || "").trim().toLowerCase()).filter(Boolean);
    const { data: people, error: peopleError } = emails.length
      ? await supabase.from("users").select("id, email").in("email", emails)
      : { data: [], error: null };
    if (peopleError) return err(peopleError.message);

    const idByEmail = Object.fromEntries(
      (people || []).map((u: { id: string; email: string }) => [String(u.email).toLowerCase(), u.id])
    );

    const { data: form, error: formError } = await supabase
      .from("registration_forms").select("fields").eq("id", body.formId).single();
    if (formError || !form) return err(formError?.message || "Registration form not found.");

    const identityAnswer = (answers: Record<string, unknown>, source: string, keys: string[]) => {
      const sourced = (form.fields || [])
        .filter((field: { source?: string }) => field.source === source)
        .map((field: { key: string }) => field.key);
      for (const key of [...sourced, ...keys]) {
        const value = String(answers[key] ?? "").trim();
        if (value) return value;
      }
      return null;
    };

    const toInsert: Record<string, unknown>[] = [];
    const unmatched: string[] = [];

    for (const r of rows) {
      const email = String(r.__email || "").trim().toLowerCase();
      const uid = idByEmail[email];
      if (email && !uid) { unmatched.push(email); continue; }

      const answers = { ...r };
      delete answers.__email;

      toInsert.push({
        form_id: body.formId,
        user_id: uid || null,
        guest_name: uid ? null : (
          [identityAnswer(answers, "profile.first_name", ["first_name"]),
            identityAnswer(answers, "profile.last_name", ["last_name"])].filter(Boolean).join(" ")
          || identityAnswer(answers, "profile.full_name", ["full_name", "name"])),
        guest_phone: uid ? null : identityAnswer(answers, "profile.mobile_number", ["mobile_number", "phone"]),
        answers,
        form_snapshot: form?.fields || [],
        status: body.status || "submitted",
        payment_status: "not_required",
        submitted_at: new Date().toISOString(),
        imported_from: body.source || "Google Forms",
      });
    }

    let imported = 0;
    if (toInsert.length) {
      // Ignore anyone who already has a registration on this form rather than
      // failing the whole batch on the unique constraint
      const { data, error } = await supabase
        .from("registrations")
        .upsert(toInsert, { onConflict: "form_id,user_id", ignoreDuplicates: true })
        .select("id");
      if (error) return err(error.message);
      imported = (data || []).length;
    }

    return ok({ imported, skipped: toInsert.length - imported, unmatched });
  }

  // POST /preview-certificate — render whatever is on the editor canvas right
  // now against sample data, so a design can be checked before anyone earns one
  if (p0 === "preview-certificate") {
    const bytes = await renderCertificate({
      fields: body.fields || [],
      backgroundUrl: body.backgroundUrl || null,
      orientation: body.orientation || "landscape",
      snapshot: { ...SAMPLE_SNAPSHOT, ...(body.snapshot || {}) },
      verifyUrl: `${STUDENT_SITE}/verify/SAMPLE-2026-0001`,
    });
    return new NextResponse(Buffer.from(bytes), {
      headers: { "Content-Type": "application/pdf", "Content-Disposition": "inline; filename=preview.pdf" },
    });
  }

  // POST /add-certificate-template
  if (p0 === "add-certificate-template") {
    const { data, error } = await supabase.from("certificate_templates").insert({
      name:           body.name || "Untitled certificate",
      background_url: body.backgroundUrl || null,
      theme:          body.theme || "plain",
      orientation:    body.orientation || "landscape",
      fields:         body.fields || starterFields(body.theme || "plain"),
    }).select().single();
    if (error) return err(error.message);
    return ok({ template: cam(data) });
  }

  // POST /issue-certificates
  if (p0 === "issue-certificates") {
    const { data, error } = await supabase.rpc("admin_issue_certificates", {
      p_session_id: body.sessionId,
      p_candidate_ids: body.candidateIds?.length ? body.candidateIds : null,
      p_actor: actorFrom(req),
      p_reason: body.reason || null,
    });
    if (error) return err(error.message);
    return ok(data);
  }

  // POST /set-certificate-entitlements
  if (p0 === "set-certificate-entitlements") {
    const ids = Array.isArray(body.candidateIds) ? body.candidateIds : [];
    if (!body.sessionId || ids.length === 0 || ids.length > 1000) {
      return err("Select between 1 and 1000 candidates.");
    }
    const { data, error } = await supabase.rpc("admin_set_certificate_entitlements", {
      p_session_id: body.sessionId,
      p_candidate_ids: ids,
      p_status: body.status,
      p_actor: actorFrom(req),
      p_reference: body.reference || null,
      p_note: body.note || null,
      p_amount_paid: body.amountPaid === "" || body.amountPaid == null ? null : Number(body.amountPaid),
    });
    if (error) return err(error.message);
    return ok(data);
  }

  // POST /revoke-certificate
  if (p0 === "revoke-certificate") {
    const { error } = await supabase.rpc("admin_revoke_certificate", {
      p_certificate_id: body.certificateId,
      p_actor: actorFrom(req),
      p_reason: body.reason || null,
    });
    if (error) return err(error.message);
    return ok({ success: true });
  }

  // POST /reissue-certificate
  if (p0 === "reissue-certificate") {
    const { data, error } = await supabase.rpc("admin_reissue_certificate", {
      p_certificate_id: body.certificateId,
      p_actor: actorFrom(req),
      p_reason: body.reason || null,
    });
    if (error) return err(error.message);
    return ok(data);
  }

  // POST /create-exam-session
  if (p0 === "create-exam-session") {
    if (!body.examId) return err("Choose which assessment this sitting uses.");

    // A code people will type off a printed slip or a WhatsApp message
    const base = String(body.sessionCode || body.title || "EXAM")
      .toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24);
    const code = base || "EXAM";

    const { data, error } = await supabase.from("exam_sessions").insert({
      exam_id:                   body.examId,
      title:                     body.title,
      session_code:              code,
      starts_at:                 body.startsAt || null,
      ends_at:                   body.endsAt || null,
      duration_minutes:          Number(body.durationMinutes) || 60,
      status:                    body.status || "scheduled",
      show_results_to_candidate: body.showResultsToCandidate ?? false,
      shuffle_questions:         body.shuffleQuestions ?? true,
      lock_to_device:            body.lockToDevice ?? true,
      max_tab_switches:          body.maxTabSwitches ?? 3,
    }).select().single();

    if (error) {
      if (error.code === "23505") return err("That session code is already in use. Pick another.");
      return err(error.message);
    }
    return ok({ session: cam(data) });
  }

  // Both review and commit revalidate on the server; SQL applies the batch atomically.
  if (p0 === "import-paper-results") {
    if (!body.sessionId || !/^[0-9a-f-]{36}$/i.test(body.sessionId)) return err("Choose a valid sitting.");
    const validation = validatePaperRows(body.rows);
    if (validation) return err(validation);
    const { data, error } = await supabase.rpc("admin_import_paper_results", {
      p_session_id: body.sessionId, p_rows: body.rows, p_actor: actorFrom(req),
      p_filename: String(body.filename || "").slice(0, 255), p_commit: body.commit === true,
      p_review: typeof body.review === "string" ? body.review : null,
      p_correct: body.correct === true, p_reason: String(body.reason || "").slice(0, 2000),
    });
    if (error) return err(error.message);
    return ok(data);
  }

  // POST /generate-candidates — bulk credential issue
  if (p0 === "exam-registration-preview" || p0 === "add-registration-candidates") {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuid.test(body.sessionId) || !uuid.test(body.formId)) return err("Choose an exam sitting and registration form.");
    const adding = p0 === "add-registration-candidates";
    if (adding && (!Array.isArray(body.registrationIds) || !body.registrationIds.length || body.registrationIds.length > 1000
      || body.registrationIds.some((id: unknown) => typeof id !== "string" || !uuid.test(id)))) {
      return err("Select between 1 and 1000 registrations.");
    }
    const { data, error } = await supabase.rpc(adding ? "admin_add_registration_candidates" : "admin_exam_registration_preview", {
      p_session_id: body.sessionId, p_form_id: body.formId,
      ...(adding ? { p_registration_ids: body.registrationIds, p_actor: actorFrom(req) } : {}),
    });
    if (error) return err(error.message);
    return ok(adding ? data : { registrations: data });
  }

  if (p0 === "generate-candidates") {
    const people = Array.isArray(body.people) ? body.people : [];
    if (!body.sessionId) return err("No exam sitting given.");
    if (people.length === 0) return err("Add at least one candidate.");

    const { data, error } = await supabase.rpc("admin_generate_candidates", {
      p_session_id: body.sessionId,
      p_people: people,
    });
    if (error) return err(error.message);
    return ok(data);
  }

  // POST /update-exam-candidate — audited corrections to the identity shown
  // in results, exports, transcripts and future/reissued certificates.
  if (p0 === "update-exam-candidate") {
    const candidateId = String(body.candidateId || "");
    const fullName = String(body.fullName || "").trim();
    const school = String(body.school || "").trim();
    const grade = String(body.grade || "").trim();
    const reason = String(body.reason || "").trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(candidateId)) return err("Candidate not found.");
    if (fullName.length < 2 || fullName.length > 160) return err("Enter the candidate name using 2 to 160 characters.");
    if (school.length > 200) return err("School must be 200 characters or fewer.");
    if (grade.length > 80) return err("Grade must be 80 characters or fewer.");
    if (reason.length < 3 || reason.length > 500) return err("Give a reason using 3 to 500 characters.");
    const { data, error } = await supabase.rpc("admin_update_exam_candidate", {
      p_candidate_id: candidateId, p_full_name: fullName, p_school: school || null,
      p_grade: grade || null, p_actor: actorFrom(req), p_reason: reason,
    });
    if (error) return err(error.message);
    return ok(data);
  }

  // POST /candidate-action — invigilator controls on one candidate
  if (p0 === "candidate-action") {
    if (body.action === "include_timeout" || body.action === "exclude_timeout") {
      const { data, error } = await supabase.rpc("admin_set_timeout_result", {
        p_candidate_id: body.candidateId, p_include: body.action === "include_timeout",
        p_actor: actorFrom(req), p_reason: body.reason || null,
      });
      if (error) return err(error.message);
      return ok(data);
    }
    if (body.action === "unlink_account") {
      const { data, error } = await supabase.rpc("admin_unlink_exam_account", {
        p_candidate_id: body.candidateId, p_actor: actorFrom(req), p_reason: body.reason || null,
      });
      if (error) return err(error.message);
      return ok(data);
    }
    const { error } = await supabase.rpc("admin_candidate_action", {
      p_candidate_id: body.candidateId,
      p_action: body.action,
      p_minutes: Number(body.minutes) || 0,
      p_actor: actorFrom(req),
      p_reason: body.reason || null,
    });
    if (error) return err(error.message);
    return ok({ success: true });
  }

  // POST /session-action — invigilator controls on the whole sitting
  if (p0 === "session-action") {
    const { data, error } = await supabase.rpc("admin_session_action", {
      p_session_id: body.sessionId,
      p_action: body.action,
      p_value: Number(body.value) || 0,
      p_flag: body.flag ?? null,
      p_actor: actorFrom(req),
      p_reason: body.reason || null,
    });
    if (error) return err(error.message);
    return ok(data);
  }

  // POST /recalculate-session-scores — preview by default. Applying requires
  // an explicit flag and a written reason; the RPC audits every changed row.
  if (p0 === "recalculate-session-scores") {
    const apply = body.apply === true;
    const reason = String(body.reason || "").trim();
    if (apply && reason.length < 3) return err("Give a reason before applying score corrections.");
    const { data, error } = await supabase.rpc("admin_recalculate_session_scores", {
      p_session_id: body.sessionId,
      p_actor: actorFrom(req),
      p_reason: reason,
      p_apply: apply,
    });
    if (error) return err(error.message);
    return ok(data);
  }

  // POST /dismiss-announcement
  if (p0 === "dismiss-announcement") {
    const { error } = await supabase.from("user_announcement_dismissals").upsert({
      user_id: body.userId,
      announcement_id: body.announcementId,
      dismissed_at: new Date().toISOString(),
    }, { onConflict: "user_id,announcement_id" });
    if (error) return err(error.message);
    return ok({ dismissed: true });
  }

  // POST /add-badge
  if (p0 === "add-badge") {
    const { data, error } = await supabase.from("badges").insert({
      name: body.name,
      description: body.description,
      icon: body.icon,
      color: body.color,
      criteria: body.criteria,
      criteria_value: body.criteriaValue,
      type: body.type,
      is_active: body.isActive !== false,
    }).select().single();
    if (error) return err(error.message);
    return ok({ badge: cam(data) });
  }

  // POST /add-camp
  if (p0 === "add-camp") {
    const { data, error } = await supabase.from("camps").insert({
      name: body.name,
      description: body.description,
      start_date: body.startDate,
      end_date: body.endDate,
      location: body.location,
      is_virtual: body.isVirtual || false,
      cost: parseFloat(body.cost) || 0,
      capacity: body.capacity ? parseInt(body.capacity) : null,
      type: body.type || [],
      image: body.image,
      link: body.link,
      publish: body.publish || false,
    }).select().single();
    if (error) return err(error.message);
    return ok({ camp: cam(data) });
  }

  // POST /add-track
  if (p0 === "add-track") {
    const slug = body.slug || (body.name || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
    const { data, error } = await supabase.from("tracks").insert({
      name: body.name,
      slug,
      description: body.description,
      icon: body.icon,
      color: body.color,
      sort_order: body.sortOrder ?? 0,
      is_active: body.isActive !== false,
    }).select().single();
    if (error) return err(error.message);
    return ok({ track: cam(data) });
  }

  // POST /add-competition
  if (p0 === "add-competition") {
    const { data, error } = await supabase.from("competitions").insert({
      name: body.name || body.title,
      description: body.description,
      start_date: body.startDate,
      end_date: body.endDate,
      year: body.year ? String(body.year) : null,
      material_cost: parseFloat(body.materialCost) || 0,
      assessment_cost: parseFloat(body.assessmentCost) || 0,
      link: body.link,
      customizable_button: body.customizableButton,
      type: body.type || [],
      sub_types: body.subTypes || [],
      assessments: body.assessments || [],
      courses: body.courses || [],
      image: body.image || null,
    }).select().single();
    if (error) return err(error.message);
    return ok({ program: cam(data) });
  }

  // POST /add-course
  if (p0 === "add-course") {
    const { data, error } = await supabase.from("courses").insert({
      title: body.title,
      description: body.description,
      grade: body.grade || [],
      category: body.category || [],
      thumbnail: body.thumbnail,
      program: body.program || [],
      duration: body.duration,
      publish: body.publish || false,
      cost: body.cost ? String(body.cost) : null,
      tags: body.tags || [],
      features: body.features || [],
      level: body.level,
      instructor: body.instructor,
      featured: body.featured || false,
      steps: body.steps || [],
    }).select().single();
    if (error) return err(error.message);
    return ok({ course: cam(data) });
  }

  // POST /add-exam
  if (p0 === "add-exam") {
    const { data, error } = await insertExamRow(examRow(body));
    if (error) return err(error.message);
    return ok({ exam: cam(data as Record<string, unknown>) });
  }

  // POST /bulk-add-exam — create an exam from a parsed spreadsheet, or append
  // the parsed questions onto an exam that already exists.
  if (p0 === "bulk-add-exam") {
    const incoming = normalizeExamQuestions(body.questions);
    if (incoming.length === 0) return err("No questions to import.");

    if (body.examId) {
      const { data: existing, error: readErr } = await supabase
        .from("exams").select("id, questions").eq("id", body.examId).single();
      if (readErr) return err(readErr.message);

      const merged = normalizeExamQuestions([...(existing.questions || []), ...incoming]);
      const { data, error } = await supabase
        .from("exams")
        .update({ questions: merged, number_of_questions: merged.length })
        .eq("id", body.examId).select().single();
      if (error) return err(error.message);
      return ok({ exam: cam(data), imported: incoming.length, total: merged.length });
    }

    const row = examRow({ ...body, numberOfQuestions: incoming.length });
    const { data, dropped, error } = await insertExamRow(row);
    if (error) return err(error.message);
    return ok({
      exam: cam(data as Record<string, unknown>),
      imported: incoming.length,
      total: incoming.length,
      dropped,
    });
  }

  // POST /add-flashcard
  if (p0 === "add-flashcard") {
    const { data, error } = await supabase.from("flashcards").insert({
      course_id:  body.courseId  || null,
      track_id:   body.trackId   || null,
      grade:      body.grade     || null,
      subject:    body.subject   || null,
      question:   body.question,
      answer:     body.answer,
      difficulty: body.difficulty,
    }).select().single();
    if (error) return err(error.message);
    return ok({ flashcard: cam(data) });
  }

  // POST /add-group
  if (p0 === "add-group") {
    const { data, error } = await supabase.from("groups").insert({
      name: body.name,
      description: body.description,
      image: body.image,
      category: body.category,
      is_open: body.isOpen !== false,
      featured: body.featured || false,
    }).select().single();
    if (error) return err(error.message);
    return ok({ group: cam(data) });
  }

  // POST /add-interest
  if (p0 === "add-interest") {
    const { data, error } = await supabase.from("interests").insert({
      name: body.name || body.interest,
    }).select().single();
    if (error) return err(error.message);
    return ok({ interest: cam(data) });
  }

  // POST /add-pathway
  if (p0 === "add-pathway") {
    const { data, error } = await supabase.from("pathways").insert({
      title:       body.title,
      description: body.description,
      thumbnail:   body.thumbnail,
      courses:     body.courses || [],
      grade:       body.grade   || [],
      category:    body.category || [],
      tags:        body.tags    || [],
      cost:        body.cost    || null,
      publish:     body.publish || false,
      featured:    body.featured || false,
    }).select().single();
    if (error) return err(error.message);
    return ok({ pathway: cam(data) });
  }

  // POST /add-addon
  if (p0 === "add-addon") {
    const { data, error } = await supabase.from("addons").insert({
      name:        body.name,
      description: body.description,
      cost:        body.cost || null,
      type:        body.type || null,
      image:       body.image || null,
      content:     body.content || null,
      is_active:   body.isActive !== false,
    }).select().single();
    if (error) return err(error.message);
    return ok({ addon: cam(data) });
  }

  // POST /add-enrollment
  if (p0 === "add-enrollment") {
    const { data, error } = await supabase.from("enrollments").insert({
      user_id:           body.userId,
      course_id:         body.courseId,
      payment_reference: body.paymentReference || null,
      amount:            body.amount ? parseFloat(String(body.amount)) : null,
      status:            body.status || "active",
      enrolled_at:       body.enrolledAt || new Date().toISOString(),
    }).select().single();
    if (error) return err(error.message);
    return ok({ enrollment: cam(data) });
  }

  // POST /add-timed-challenge  — inserts into timed_challenge_sets
  //
  // course_id is the course's mongo_id, matching flashcards, because that is
  // the id the student app carries through the flashcards page. Without a
  // course or a track on the row there is nothing for a student to match it
  // to, which is exactly why this feature never reached anybody.
  if (p0 === "add-timed-challenge") {
    const { data, error } = await supabase.from("timed_challenge_sets").insert({
      title:     body.title,
      duration:  body.duration || 30,
      questions: body.questions || [],
      course_id: body.courseId || null,
      track_id:  body.trackId  || null,
      grade:     body.grade    || null,
      subject:   body.subject  || null,
      publish:   body.publish === true,
    }).select().single();
    if (error) return err(error.message);
    return ok({ challenge: cam(data) });
  }

  // POST /update-timed-challenge/:id  — used for the publish toggle and for
  // correcting a challenge after it has been saved
  if (p0 === "update-timed-challenge" && slug[1]) {
    const patch: Record<string, unknown> = {};
    if (body.title     !== undefined) patch.title     = body.title;
    if (body.duration  !== undefined) patch.duration  = Number(body.duration) || 30;
    if (body.questions !== undefined) patch.questions = body.questions;
    if (body.courseId  !== undefined) patch.course_id = body.courseId || null;
    if (body.trackId   !== undefined) patch.track_id  = body.trackId  || null;
    if (body.grade     !== undefined) patch.grade     = body.grade    || null;
    if (body.subject   !== undefined) patch.subject   = body.subject  || null;
    if (body.publish   !== undefined) patch.publish   = body.publish === true;

    const { data, error } = await supabase.from("timed_challenge_sets")
      .update(patch).eq("id", slug[1]).select().single();
    if (error) return err(error.message);
    return ok({ challenge: cam(data) });
  }

  // POST /generate-practice-content/:id
  // Loops through every question in the exam, generates missing explanation + hint
  // via Groq, then writes the enriched questions back to Supabase.
  // Students then read stored text — zero runtime AI calls.
  if (p0 === "generate-practice-content" && slug[1]) {
    const examId = slug[1];
    const GROQ_KEY = process.env.GROQ_API_KEY?.trim();
    if (!GROQ_KEY) return err("Practice generation needs GROQ_API_KEY in the server environment.", 503);

    const { data: examRow, error: fetchErr } = await supabase
      .from("exams")
      .select("questions")
      .or(`id.eq.${examId},mongo_id.eq.${examId}`)
      .single();
    if (fetchErr || !examRow) return err("Exam not found");

    const questions: Record<string, unknown>[] = Array.isArray(examRow.questions) ? examRow.questions : [];
    const GROQ_URL   = "https://api.groq.com/openai/v1/chat/completions";
    const GROQ_MODEL = "openai/gpt-oss-120b";

    async function groq(system: string, user: string): Promise<string> {
      const res = await fetch(GROQ_URL, {
        method: "POST",
        signal: AbortSignal.timeout(15_000),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${GROQ_KEY}` },
        body: JSON.stringify({
          model: GROQ_MODEL,
          max_completion_tokens: 1024,
          reasoning_effort: "low",
          messages: [{ role: "system", content: system }, { role: "user", content: user }],
        }),
      });
      if (res.status === 401 || res.status === 403) {
        throw new Error("Groq rejected the server key or denied access to the generation model.");
      }
      if (res.status === 429) throw new Error("Groq reached its request limit. Try generating again shortly.");
      if (!res.ok) throw new Error(`Groq could not generate practice content (HTTP ${res.status}).`);
      const d = await res.json() as { choices?: { message?: { content?: string } }[] };
      const content = d.choices?.[0]?.message?.content?.trim();
      if (!content) throw new Error("Groq returned no practice content. Try generating again.");
      return content;
    }

    const EXPLANATION_SYSTEM = `You write short explanations for school exam questions for students in Africa.
Rules: Explain why the correct answer is right in 2 to 3 sentences. Plain, direct language for secondary school level. Do not start with "The correct answer is". Do not use em dashes. Do not use filler phrases like "Great job" or "Well done". Your output must not contain em dashes.`;

    const HINT_SYSTEM = `You write hints for school exam questions for students in Africa.
Rules: Never reveal the correct answer or its letter. Lead the student toward the right reasoning with a guiding question or key concept. Maximum 2 sentences. Plain English for secondary school level. Do not use em dashes. Do not start with "Think about" every time. Your output must not contain em dashes.`;

    const summary = { hintsGenerated: 0, explanationsGenerated: 0, hintsMissing: 0, explanationsMissing: 0 };
    let generationError: string | undefined;

    const enriched = await Promise.all(
      questions.map(async (q) => {
        const opts: string[] = Array.isArray(q.answers)
          ? (q.answers as string[])
          : Array.isArray(q.options) ? (q.options as string[]) : [];

        const correctStr = q.correctAnswer ?? q.correct_answer ?? q.correct ?? q.answer ?? "";
        const correctIdx = typeof correctStr === "number"
          ? correctStr
          : opts.findIndex((o) => String(o) === String(correctStr));
        const correctOption = opts[correctIdx] ?? "";

        const optLines = opts.map((o, i) => `${String.fromCharCode(65 + i)}. ${o}`).join("\n");
        const questionText = String(q.question || "");

        const needsExplanation = !q.explanation || String(q.explanation).trim() === "";
        const needsHint        = !q.hint        || String(q.hint).trim()        === "";

        const updates: Record<string, unknown> = {};
        const prompt = `Question: ${questionText}\nOptions:\n${optLines}`;
        const attempt = async (system: string, user: string) => {
          try {
            return await groq(system, user);
          } catch (error) {
            generationError ??= error instanceof Error ? error.message : "Groq could not generate practice content.";
            return null;
          }
        };

        if (needsHint) {
          const hint = await attempt(HINT_SYSTEM, `${prompt}\n\nWrite a hint.`);
          if (hint) {
            updates.hint = hint;
            summary.hintsGenerated++;
          } else summary.hintsMissing++;
        }
        if (needsExplanation) {
          const explanation = correctOption
            ? await attempt(EXPLANATION_SYSTEM, `${prompt}\nCorrect answer: ${correctOption}\n\nWrite the explanation.`)
            : null;
          if (explanation) {
            updates.explanation = explanation;
            summary.explanationsGenerated++;
          } else summary.explanationsMissing++;
        }

        return { ...q, ...updates };
      })
    );

    const result = { ...summary, warning: generationError };
    if (!summary.hintsGenerated && !summary.explanationsGenerated) return ok(result);

    const { error: updateErr } = await supabase
      .from("exams")
      .update({ questions: enriched, updated_at: new Date().toISOString() })
      .or(`id.eq.${examId},mongo_id.eq.${examId}`);

    if (updateErr) return err(updateErr.message);
    return ok(result);
  }

  return err("Not found", 404);
}

// ── PUT ────────────────────────────────────────────────────────────────────

export async function PUT(req: NextRequest, { params }: { params: Promise<{ slug: string[] }> }) {
  const { slug } = await params;
  const [p0, p1, p2] = slug;
  const denied = guard(req, p0);
  if (denied) return denied;
  let body: Record<string, unknown>;
  try {
    body = await req.json() as Record<string, unknown>;
  } catch {
    return err("The assessment changes could not be read. Reload the page and try again.");
  }

  // PUT /update-product/:id
  if (p0 === "update-product" && p1) {
    const row = productRow(body);

    if (Object.keys(row).length) {
      const { error } = await supabase
        .from("marketplace_products").update(row).eq("id", p1);
      if (error) return err(error.message);
    }

    // file_url is sent as its own key because it lives in product_files, the
    // table with no read policy. An empty string means detach the file.
    if (body.file_url !== undefined) {
      if (body.file_url) {
        const { error } = await supabase.from("product_files").upsert({
          product_id: p1,
          file_url: body.file_url,
          file_name: body.file_name || null,
          updated_at: new Date().toISOString(),
        });
        if (error) return err(error.message);
      } else {
        await supabase.from("product_files").delete().eq("product_id", p1);
      }
    }

    return ok({ success: true });
  }

  // PUT /homepage-section/:key — writes the draft, never the live content.
  // Publishing is a separate, deliberate action.
  if (p0 === "homepage-section" && p1) {
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };

    if (body.content !== undefined) patch.draft = body.content;
    if (body.enabled !== undefined) patch.enabled = !!body.enabled;
    if (body.sortOrder !== undefined) patch.sort_order = Number(body.sortOrder);

    const { error } = await supabase
      .from("homepage_sections").update(patch).eq("key", p1);
    if (error) return err(error.message);
    return ok({ success: true });
  }

  // PUT /homepage-order — one write for a whole reorder, so the list cannot
  // end up half renumbered if something fails partway
  if (p0 === "homepage-order") {
    const keys: string[] = Array.isArray(body.keys) ? body.keys : [];
    if (!keys.length) return err("Nothing to reorder.");

    for (let i = 0; i < keys.length; i++) {
      const { error } = await supabase
        .from("homepage_sections")
        .update({ sort_order: i, updated_at: new Date().toISOString() })
        .eq("key", keys[i]);
      if (error) return err(error.message);
    }
    return ok({ success: true });
  }

  // PUT /publish-homepage
  if (p0 === "publish-homepage") {
    const { data, error } = await supabase.rpc("publish_homepage");
    if (error) return err(error.message);
    return ok({ success: true, sections: data?.sections ?? 0 });
  }

  // PUT /discard-homepage-draft
  if (p0 === "discard-homepage-draft") {
    const { error } = await supabase.rpc("discard_homepage_draft");
    if (error) return err(error.message);
    return ok({ success: true });
  }

  // PUT /order-fulfilment/:id — packed, dispatched, delivered
  if (p0 === "order-fulfilment" && p1) {
    const stage = String(body.fulfilment || "");
    if (!["none", "pending", "dispatched", "delivered"].includes(stage)) {
      return err("Unknown delivery stage.");
    }
    const { error } = await supabase.from("orders").update({
      fulfilment: stage,
      dispatched_at: stage === "dispatched" ? new Date().toISOString() : null,
    }).eq("id", p1);
    if (error) return err(error.message);
    return ok({ success: true });
  }

  // PUT /settle-order/:id — record a payment that arrived by mobile money or
  // cash. Goes through the same function as a card payment, so access is
  // granted and stock moves in exactly one place rather than two.
  if (p0 === "settle-order" && p1) {
    const { data, error } = await supabase.rpc("admin_settle_order", {
      p_order_id: p1,
      p_reference: body.reference || null,
      p_actor: body.actor || "admin",
    });
    if (error) return err(error.message);
    if (data?.error) return err(data.error);
    return ok({ success: true, alreadyPaid: !!data?.alreadyPaid });
  }

  // PUT /grant-entitlement — hand someone access, or take it back
  if (p0 === "grant-entitlement") {
    const { userId, itemType, itemId, granted } = body;
    if (!userId || !itemType || !itemId) return err("Missing who or what.");
    const { data, error } = await supabase.rpc("admin_set_entitlement", {
      p_user_id: userId,
      p_item_type: itemType,
      p_item_id: itemId,
      p_granted: granted !== false,
    });
    if (error) return err(error.message);
    if (data?.error) return err(data.error);
    return ok({ success: true });
  }

  // PUT /set-item-tracks/:itemType/:itemId — replace the full set of track tags for one item
  if (p0 === "set-item-tracks" && p1 && p2) {
    const itemType = p1;
    const itemId = p2;
    const trackIds: string[] = Array.isArray(body.trackIds) ? body.trackIds : [];

    const del = await supabase.from("track_items").delete().eq("item_type", itemType).eq("item_id", itemId);
    if (del.error) return err(del.error.message);

    if (trackIds.length) {
      const insertRows = trackIds.map((trackId) => ({ track_id: trackId, item_type: itemType, item_id: itemId }));
      const { error } = await supabase.from("track_items").insert(insertRows);
      if (error) return err(error.message);
    }

    return ok({ success: true });
  }

  // PUT /update-camp/:id
  if (p0 === "update-camp" && p1) {
    const patch: Record<string, unknown> = {};
    if (body.name        !== undefined) patch.name        = body.name;
    if (body.description !== undefined) patch.description = body.description;
    if (body.startDate   !== undefined) patch.start_date   = body.startDate;
    if (body.endDate     !== undefined) patch.end_date     = body.endDate;
    if (body.location    !== undefined) patch.location    = body.location;
    if (body.isVirtual   !== undefined) patch.is_virtual   = body.isVirtual;
    if (body.cost        !== undefined) patch.cost        = parseFloat(String(body.cost)) || 0;
    if (body.capacity    !== undefined) patch.capacity    = body.capacity ? parseInt(String(body.capacity)) : null;
    if (body.type        !== undefined) patch.type        = body.type;
    if (body.image       !== undefined) patch.image       = body.image;
    if (body.link        !== undefined) patch.link        = body.link;
    if (body.publish     !== undefined) patch.publish     = body.publish;
    patch.updated_at = new Date().toISOString();
    const { data, error } = await supabase.from("camps").update(patch).eq("id", p1).select().single();
    if (error) return err(error.message);
    return ok({ camp: cam(data) });
  }

  // PUT /update-track/:id
  if (p0 === "update-track" && p1) {
    const patch: Record<string, unknown> = {};
    if (body.name        !== undefined) patch.name        = body.name;
    if (body.slug        !== undefined) patch.slug        = body.slug;
    if (body.description !== undefined) patch.description = body.description;
    if (body.icon        !== undefined) patch.icon        = body.icon;
    if (body.color       !== undefined) patch.color       = body.color;
    if (body.sortOrder   !== undefined) patch.sort_order  = body.sortOrder;
    if (body.isActive    !== undefined) patch.is_active   = body.isActive;
    const { data, error } = await supabase.from("tracks").update(patch).eq("id", p1).select().single();
    if (error) return err(error.message);
    return ok({ track: cam(data) });
  }

  // PUT /update-registration-form/:id
  if (p0 === "update-registration-form" && p1) {
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (body.title              !== undefined) patch.title                = body.title;
    if (body.description        !== undefined) patch.description          = body.description;
    if (body.programType        !== undefined) patch.program_type         = body.programType;
    if (body.programId          !== undefined) patch.program_id           = body.programId || null;
    if (body.programTitle       !== undefined) patch.program_title        = body.programTitle;
    if (body.fields             !== undefined) patch.fields               = body.fields;
    if (body.opensAt            !== undefined) patch.opens_at             = body.opensAt || null;
    if (body.closesAt           !== undefined) patch.closes_at            = body.closesAt || null;
    if (body.capacity           !== undefined) patch.capacity             = body.capacity ?? null;
    if (body.waitlistWhenFull   !== undefined) patch.waitlist_when_full   = body.waitlistWhenFull;
    if (body.requiresPayment    !== undefined) patch.requires_payment     = body.requiresPayment;
    if (body.feeAmount          !== undefined) patch.fee_amount           = body.feeAmount ?? null;
    if (body.feeCurrency        !== undefined) patch.fee_currency         = body.feeCurrency;
    if (body.status             !== undefined) patch.status               = body.status;
    if (body.confirmationMessage!== undefined) patch.confirmation_message = body.confirmationMessage;
    if (body.referencePrefix    !== undefined) patch.reference_prefix     = body.referencePrefix;
    if (body.slug               !== undefined) patch.slug                 = body.slug || null;
    if (body.coverImageUrl      !== undefined) patch.cover_image_url      = body.coverImageUrl || null;
    if (body.accentColor        !== undefined) patch.accent_color         = body.accentColor;
    if (body.introHeading       !== undefined) patch.intro_heading        = body.introHeading;
    if (body.targetGrades       !== undefined) patch.target_grades        = body.targetGrades;
    // What the person sees after submitting. Card payment is not live, so the
    // instructions and the pay link have to come from here rather than from
    // a hardcoded sentence promising something that will not arrive.
    if (body.paymentNote        !== undefined) patch.payment_note         = body.paymentNote || null;
    if (body.paymentLinkUrl     !== undefined) patch.payment_link_url     = body.paymentLinkUrl || null;
    if (body.paymentLinkLabel   !== undefined) patch.payment_link_label   = body.paymentLinkLabel || null;
    if (body.postSubmitNote     !== undefined) patch.post_submit_note     = body.postSubmitNote || null;

    const { data, error } = await supabase
      .from("registration_forms").update(patch).eq("id", p1).select().single();
    if (error) return err(error.message);
    return ok({ form: cam(data) });
  }

  // PUT /update-certificate-template/:id
  if (p0 === "update-certificate-template" && p1) {
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (body.name          !== undefined) patch.name           = body.name;
    if (body.backgroundUrl !== undefined) patch.background_url = body.backgroundUrl || null;
    if (body.theme         !== undefined) patch.theme          = body.theme;
    if (body.orientation   !== undefined) patch.orientation    = body.orientation;
    if (body.fields        !== undefined) patch.fields         = body.fields;
    if (body.isActive      !== undefined) patch.is_active      = body.isActive;

    const { data, error } = await supabase
      .from("certificate_templates").update(patch).eq("id", p1).select().single();
    if (error) return err(error.message);
    return ok({ template: cam(data) });
  }

  // PUT /update-exam-session/:id
  if (p0 === "update-exam-session" && p1) {
    const patch: Record<string, unknown> = {};
    if (body.title                  !== undefined) patch.title                     = body.title;
    if (body.startsAt               !== undefined) patch.starts_at                 = body.startsAt || null;
    if (body.endsAt                 !== undefined) patch.ends_at                   = body.endsAt || null;
    if (body.durationMinutes        !== undefined) patch.duration_minutes          = Number(body.durationMinutes) || 60;
    if (body.status                 !== undefined) patch.status                    = body.status;
    if (body.showResultsToCandidate !== undefined) patch.show_results_to_candidate = body.showResultsToCandidate;
    if (body.shuffleQuestions       !== undefined) patch.shuffle_questions         = body.shuffleQuestions;
    if (body.lockToDevice           !== undefined) patch.lock_to_device            = body.lockToDevice;
    if (body.maxTabSwitches         !== undefined) patch.max_tab_switches          = body.maxTabSwitches;
    if (body.certificateMode        !== undefined) patch.certificate_mode          = body.certificateMode;
    if (body.certificateBands       !== undefined) patch.certificate_bands         = body.certificateBands;
    if (body.certificateAccessPolicy !== undefined) patch.certificate_access_policy = body.certificateAccessPolicy;
    if (body.certificateFeeAmount   !== undefined) patch.certificate_fee_amount    = body.certificateFeeAmount === "" ? null : Number(body.certificateFeeAmount);
    if (body.certificateCurrency    !== undefined) patch.certificate_currency      = String(body.certificateCurrency || "GHS").trim().toUpperCase().slice(0, 8);

    const { data, error } = await supabase.from("exam_sessions").update(patch).eq("id", p1).select().single();
    if (error) return err(error.message);
    return ok({ session: cam(data) });
  }

  // PUT /update-announcement/:id
  if (p0 === "update-announcement" && p1) {
    const patch: Record<string, unknown> = {};
    if (body.title         !== undefined) patch.title          = body.title;
    if (body.body          !== undefined) patch.body           = body.body;
    if (body.ctaLabel      !== undefined) patch.cta_label      = body.ctaLabel;
    if (body.ctaLink       !== undefined) patch.cta_link       = body.ctaLink;
    if (body.targetAudience !== undefined) patch.target_audience = body.targetAudience;
    if (body.publishDate   !== undefined) patch.publish_date   = body.publishDate || null;
    if (body.isPublished   !== undefined) patch.is_published   = body.isPublished;
    if (body.type          !== undefined) patch.type           = body.type;
    if (body.contentId     !== undefined) patch.content_id     = body.contentId || null;
    if (body.targetGrades  !== undefined) patch.target_grades  = body.targetGrades;
    if (body.targetTracks  !== undefined) patch.target_tracks  = body.targetTracks;
    if (body.expiresAt     !== undefined) patch.expires_at     = body.expiresAt || null;
    if (body.isPinned      !== undefined) patch.is_pinned      = body.isPinned;
    const { data, error } = await supabase.from("announcements").update(patch).eq("id", p1).select().single();
    if (error) return err(error.message);
    return ok({ announcement: cam(data) });
  }

  // PUT /update-badge/:id
  if (p0 === "update-badge" && p1) {
    const patch: Record<string, unknown> = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.description !== undefined) patch.description = body.description;
    if (body.icon !== undefined) patch.icon = body.icon;
    if (body.color !== undefined) patch.color = body.color;
    if (body.criteria !== undefined) patch.criteria = body.criteria;
    if (body.criteriaValue !== undefined) patch.criteria_value = body.criteriaValue;
    if (body.type !== undefined) patch.type = body.type;
    if (body.isActive !== undefined) patch.is_active = body.isActive;
    patch.updated_at = new Date().toISOString();
    const { data, error } = await supabase.from("badges").update(patch).or(`id.eq.${p1},mongo_id.eq.${p1}`).select().single();
    if (error) return err(error.message);
    return ok({ badge: cam(data) });
  }

  // PUT /update-course/:id
  if (p0 === "update-course" && p1) {
    const patch: Record<string, unknown> = {};
    if (body.title       !== undefined) patch.title       = body.title;
    if (body.description !== undefined) patch.description = body.description;
    // courses.grade is a text[] of every grade the course covers, not a
    // single integer like users.grade. Passing it through parseGrade would
    // collapse ["3","4"] to null and wipe the tagging.
    if (body.grade       !== undefined) patch.grade       = body.grade;
    if (body.category    !== undefined) patch.category    = body.category;
    if (body.thumbnail   !== undefined) patch.thumbnail   = body.thumbnail;
    if (body.program     !== undefined) patch.program     = body.program;
    if (body.duration    !== undefined) patch.duration    = body.duration;
    if (body.publish     !== undefined) patch.publish     = body.publish;
    if (body.cost        !== undefined) patch.cost        = body.cost ? String(body.cost) : null;
    if (body.tags        !== undefined) patch.tags        = body.tags;
    if (body.features    !== undefined) patch.features    = body.features;
    if (body.level       !== undefined) patch.level       = body.level;
    if (body.instructor  !== undefined) patch.instructor  = body.instructor;
    if (body.featured    !== undefined) patch.featured    = body.featured;
    if (body.steps       !== undefined) patch.steps       = body.steps;
    patch.updated_at = new Date().toISOString();
    const { data, error } = await supabase.from("courses").update(patch).or(`id.eq.${p1},mongo_id.eq.${p1}`).select().single();
    if (error) return err(error.message);
    return ok({ course: cam(data) });
  }

  // PUT /update-competition/:id
  if (p0 === "update-competition" && p1) {
    const patch: Record<string, unknown> = {};
    if (body.name              !== undefined) patch.name               = body.name;
    if (body.description       !== undefined) patch.description        = body.description;
    if (body.startDate         !== undefined) patch.start_date         = body.startDate;
    if (body.endDate           !== undefined) patch.end_date           = body.endDate;
    if (body.year              !== undefined) patch.year               = String(body.year);
    if (body.materialCost      !== undefined) patch.material_cost      = parseFloat(String(body.materialCost)) || 0;
    if (body.assessmentCost    !== undefined) patch.assessment_cost    = parseFloat(String(body.assessmentCost)) || 0;
    if (body.link              !== undefined) patch.link               = body.link;
    if (body.customizableButton !== undefined) patch.customizable_button = body.customizableButton;
    if (body.type              !== undefined) patch.type               = body.type;
    if (body.subTypes          !== undefined) patch.sub_types          = body.subTypes;
    if (body.assessments       !== undefined) patch.assessments        = body.assessments;
    if (body.courses           !== undefined) patch.courses            = body.courses;
    if (body.image             !== undefined) patch.image              = body.image;
    patch.updated_at = new Date().toISOString();
    const { data, error } = await supabase.from("competitions").update(patch).or(`id.eq.${p1},mongo_id.eq.${p1}`).select().single();
    if (error) return err(error.message);
    return ok({ program: cam(data) });
  }

  // PUT /update-exam/:id
  if (p0 === "update-exam" && p1) {
    const patch: Record<string, unknown> = {};
    let requestedQuestionCount: number | null = null;
    if (body.title              !== undefined) patch.title               = body.title;
    if (body.description        !== undefined) patch.description         = body.description;
    if (body.numberOfQuestions  !== undefined) patch.number_of_questions = body.numberOfQuestions;
    if (body.grade              !== undefined) patch.grade               = body.grade;
    if (body.level              !== undefined) patch.level               = body.level;
    if (body.difficulty         !== undefined) patch.difficulty          = body.difficulty;
    if (body.instructor         !== undefined) patch.instructor          = body.instructor;
    if (body.program            !== undefined) patch.program             = body.program;
    if (body.tags               !== undefined) patch.tags                = body.tags;
    if (body.image              !== undefined) patch.image               = body.image;
    if (body.time               !== undefined) patch.time                = body.time;
    if (body.featured           !== undefined) patch.featured            = body.featured;
    if (body.published          !== undefined) patch.publish             = body.published;
    if (body.publish            !== undefined) patch.publish             = body.publish;
    if (body.contest            !== undefined) patch.contest             = body.contest;
    if (body.questions          !== undefined) {
      const questions = normalizeExamQuestions(body.questions);
      patch.questions = questions;
      patch.number_of_questions = questions.length;
      requestedQuestionCount = questions.length;
    }
    // Instructions could be written at creation but never edited afterwards,
    // because this patch never carried them.
    if (body.instructions       !== undefined) patch.instructions        = body.instructions;
    if (body.attemptsAllowed    !== undefined) patch.attempts_allowed    = body.attemptsAllowed;
    if (body.allowQuizReview    !== undefined) patch.allow_quiz_review   = body.allowQuizReview;
    if (body.displayScores      !== undefined) patch.display_scores      = body.displayScores;
    if (body.showFeedbackForm   !== undefined) patch.show_feedback_form  = body.showFeedbackForm;
    if (body.shuffleQuestions   !== undefined) patch.shuffle_questions   = body.shuffleQuestions;
    // Same CHECK constraint as on insert: silently ignore a value the column
    // would reject rather than failing the whole update.
    if (typeof body.mode === "string" && EXAM_MODES.includes(body.mode)) patch.mode = body.mode;
    if (body.hintsEnabled       !== undefined) patch.hints_enabled       = body.hintsEnabled;
    if (Object.keys(patch).length === 0) return err("No assessment changes were received. Reload the page and try again.");
    patch.updated_at = new Date().toISOString();
    const { data, error } = await supabase.from("exams").update(patch).or(`id.eq.${p1},mongo_id.eq.${p1}`).select().single();
    if (error) return err(error.message);
    const storedQuestions = Array.isArray(data?.questions) ? data.questions.length : 0;
    if (requestedQuestionCount !== null && storedQuestions !== requestedQuestionCount) {
      return err(`The database returned ${storedQuestions} questions after saving ${requestedQuestionCount}. Reload and try again.`, 409);
    }
    return ok({ exam: cam(data), savedQuestionCount: requestedQuestionCount });
  }

  // PUT /update-user/:id
  if (p0 === "update-user" && p1) {
    const patch: Record<string, unknown> = {};
    if (body.role             !== undefined) patch.role              = body.role;
    if (body.isSuspended      !== undefined) patch.is_suspended      = body.isSuspended;
    if (body.password         !== undefined) patch.password          = body.password;
    if (body.firstName        !== undefined) patch.first_name        = body.firstName;
    if (body.lastName         !== undefined) patch.last_name         = body.lastName;
    if (body.email            !== undefined) patch.email             = body.email;
    if (body.mobileNumber     !== undefined) patch.mobile_number     = body.mobileNumber;
    if (body.dob              !== undefined) patch.dob               = body.dob;
    if (body.gender           !== undefined) patch.gender            = body.gender;
    if (body.country          !== undefined) patch.country           = body.country;
    if (body.school           !== undefined) patch.school            = body.school;
    // users.grade is a single integer 1 to 12 and the column enforces it
    if (body.grade            !== undefined) patch.grade             = parseGrade(body.grade);
    if (body.category         !== undefined) patch.category          = body.category;
    patch.updated_at = new Date().toISOString();
    const { data, error } = await supabase.from("users").update(patch).or(`id.eq.${p1},mongo_id.eq.${p1}`).select().single();
    if (error) return err(error.message);
    return ok({ user: cam(data) });
  }

  // PUT /update-flashcard/:id
  if (p0 === "update-flashcard" && p1) {
    const patch: Record<string, unknown> = {};
    if (body.question   !== undefined) patch.question   = body.question;
    if (body.answer     !== undefined) patch.answer     = body.answer;
    if (body.difficulty !== undefined) patch.difficulty = body.difficulty;
    if (body.courseId   !== undefined) patch.course_id  = body.courseId  || null;
    if (body.trackId    !== undefined) patch.track_id   = body.trackId   || null;
    if (body.grade      !== undefined) patch.grade      = body.grade     || null;
    if (body.subject    !== undefined) patch.subject    = body.subject   || null;
    if (body.publish    !== undefined) patch.publish    = body.publish;
    if (body.featured   !== undefined) patch.featured   = body.featured;
    patch.updated_at = new Date().toISOString();
    const { data, error } = await supabase.from("flashcards").update(patch).or(`id.eq.${p1},mongo_id.eq.${p1}`).select().single();
    if (error) return err(error.message);
    return ok({ flashcard: cam(data) });
  }

  // PUT /update-pathway/:id
  if (p0 === "update-pathway" && p1) {
    const patch: Record<string, unknown> = {};
    if (body.title       !== undefined) patch.title       = body.title;
    if (body.description !== undefined) patch.description = body.description;
    if (body.thumbnail   !== undefined) patch.thumbnail   = body.thumbnail;
    if (body.courses     !== undefined) patch.courses     = body.courses;
    if (body.grade       !== undefined) patch.grade       = body.grade;
    if (body.category    !== undefined) patch.category    = body.category;
    if (body.tags        !== undefined) patch.tags        = body.tags;
    if (body.cost        !== undefined) patch.cost        = body.cost || null;
    if (body.publish     !== undefined) patch.publish     = body.publish;
    if (body.featured    !== undefined) patch.featured    = body.featured;
    patch.updated_at = new Date().toISOString();
    const { data, error } = await supabase.from("pathways").update(patch).or(`id.eq.${p1},mongo_id.eq.${p1}`).select().single();
    if (error) return err(error.message);
    return ok({ pathway: cam(data) });
  }

  // PUT /update-addon/:id
  if (p0 === "update-addon" && p1) {
    const patch: Record<string, unknown> = {};
    if (body.name        !== undefined) patch.name        = body.name;
    if (body.description !== undefined) patch.description = body.description;
    if (body.cost        !== undefined) patch.cost        = body.cost || null;
    if (body.type        !== undefined) patch.type        = body.type;
    if (body.image       !== undefined) patch.image       = body.image;
    if (body.content     !== undefined) patch.content     = body.content;
    if (body.isActive    !== undefined) patch.is_active   = body.isActive;
    patch.updated_at = new Date().toISOString();
    const { data, error } = await supabase.from("addons").update(patch).or(`id.eq.${p1},mongo_id.eq.${p1}`).select().single();
    if (error) return err(error.message);
    return ok({ addon: cam(data) });
  }

  // PUT /update-enrollment/:id  (revoke / reinstate)
  if (p0 === "update-enrollment" && p1) {
    const patch: Record<string, unknown> = {};
    if (body.status    !== undefined) patch.status    = body.status;
    if (body.amount    !== undefined) patch.amount    = parseFloat(String(body.amount));
    if (body.courseId  !== undefined) patch.course_id = body.courseId;
    if (body.userId    !== undefined) patch.user_id   = body.userId;
    patch.updated_at = new Date().toISOString();
    const { data, error } = await supabase.from("enrollments").update(patch).eq("id", p1).select().single();
    if (error) return err(error.message);
    return ok({ enrollment: cam(data) });
  }

  // PUT /update-pay-after-invoice
  if (p0 === "update-pay-after-invoice") {
    const id = body.id || body._id;
    if (!id) return err("Registration id required");
    const { data, error } = await supabase
      .from("program_registrations")
      .update({ status: "paid", updated_at: new Date().toISOString() })
      .or(`id.eq.${id},mongo_id.eq.${id}`)
      .select()
      .single();
    if (error) return err(error.message);
    return ok({ registration: cam(data) });
  }

  return err("Not found", 404);
}

// ── DELETE ─────────────────────────────────────────────────────────────────

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ slug: string[] }> }) {
  const { slug } = await params;
  const [p0, p1] = slug;
  const denied = guard(req, p0);
  if (denied) return denied;

  async function del(table: string) {
    const { error } = await supabase.from(table).delete().or(`id.eq.${p1},mongo_id.eq.${p1}`);
    if (error) return err(error.message);
    return ok({ success: true });
  }

  // camps/tracks are new tables with no mongo_id column — use eq("id") directly
  // instead of del()'s id-or-mongo_id lookup. track_items/camp_registrations
  // cascade-delete automatically via their FK ON DELETE CASCADE.
  // Archiving rather than deleting is the norm for anything sold, since an
  // order_item points back at the product. But an item that never sold is
  // just a mistake, and deleting it is what someone actually wants.
  if (p0 === "delete-product") {
    const { count } = await supabase
      .from("order_items").select("*", { count: "exact", head: true }).eq("product_id", p1);

    if (count && count > 0) {
      const { error } = await supabase
        .from("marketplace_products").update({ status: "archived" }).eq("id", p1);
      if (error) return err(error.message);
      return ok({ success: true, archived: true, orders: count });
    }

    const { error } = await supabase.from("marketplace_products").delete().eq("id", p1);
    if (error) return err(error.message);
    return ok({ success: true, archived: false });
  }

  if (p0 === "delete-camp") {
    const { error } = await supabase.from("camps").delete().eq("id", p1);
    if (error) return err(error.message);
    return ok({ success: true });
  }
  if (p0 === "delete-track") {
    const { error } = await supabase.from("tracks").delete().eq("id", p1);
    if (error) return err(error.message);
    return ok({ success: true });
  }

  // Exam tables use real uuid ids, so the legacy mongo_id fallback in del() does not apply
  if (p0 === "delete-exam-session" && p1) {
    const { error } = await supabase.from("exam_sessions").delete().eq("id", p1);
    if (error) return err(error.message);
    return ok({ success: true });
  }
  if (p0 === "delete-registration-form" && p1) {
    const { error } = await supabase.from("registration_forms").delete().eq("id", p1);
    if (error) return err("This form has registrations against it, so it cannot be deleted. Close it instead.");
    return ok({ success: true });
  }
  if (p0 === "delete-certificate-template" && p1) {
    const { error } = await supabase.from("certificate_templates").delete().eq("id", p1);
    if (error) return err("This design is in use by issued certificates, so it cannot be deleted. Switch it off instead.");
    return ok({ success: true });
  }
  // Everything pointing at a candidate cascades, so this goes through
  // admin_remove_candidate rather than deleting the row directly: it refuses
  // while a live certificate exists and writes the whole row into the audit
  // first, so the register can be rebuilt afterwards.
  if (p0 === "delete-candidate" && p1) {
    const actor = verifyToken(bearerFrom(req))?.email || "unknown";
    const reason = new URL(req.url).searchParams.get("reason") || null;
    const { data, error } = await supabase.rpc("admin_remove_candidate", {
      p_candidate_id: p1, p_actor: actor, p_reason: reason,
    });
    if (error) return err(error.message);
    return ok({ success: true, ...(data as Record<string, unknown>) });
  }

  if (p0 === "delete-admin") return del("admins");
  // Neither table has a mongo_id column, so del()'s id-or-mongo_id filter
  // made both of these return 400 every time. Deleting an announcement or a
  // badge from admin has never worked.
  if (p0 === "delete-announcement" && p1) {
    const { error } = await supabase.from("announcements").delete().eq("id", p1);
    if (error) return err(error.message);
    return ok({ success: true });
  }
  if (p0 === "delete-badge" && p1) {
    const { error } = await supabase.from("badges").delete().eq("id", p1);
    if (error) return err(error.message);
    return ok({ success: true });
  }
  if (p0 === "delete-competition") return del("competitions");
  if (p0 === "delete-course") return del("courses");
  if (p0 === "delete-exam") return del("exams");
  if (p0 === "delete-flashcard") return del("flashcards");
  if (p0 === "delete-group") return del("groups");
  if (p0 === "delete-interest") return del("interests");
  // Not del(): that matches on id or mongo_id, and timed_challenge_sets has
  // no mongo_id column, so every delete came back 400 with "column does not
  // exist". Same reason camps and tracks are handled separately above.
  if (p0 === "delete-timed-challenge" && p1) {
    const { error } = await supabase.from("timed_challenge_sets").delete().eq("id", p1);
    if (error) return err(error.message);
    return ok({ success: true });
  }
  if (p0 === "delete-pathway") return del("pathways");
  if (p0 === "delete-addon")   return del("addons");
  if (p0 === "delete-enrollment") {
    const { error } = await supabase.from("enrollments").delete().eq("id", p1);
    if (error) return err(error.message);
    return ok({ success: true });
  }

  // DELETE /delete-message/:msgId  — messages table uses uuid id, no mongo_id
  if (p0 === "delete-message" && p1) {
    const { error } = await supabase.from("messages").delete().eq("id", p1);
    if (error) return err(error.message);
    return ok({ success: true });
  }

  return err("Not found", 404);
}
