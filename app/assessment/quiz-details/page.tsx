"use client";

import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import DashboardShell from "@/components/layout/DashboardShell";
import AuthGuard from "@/components/AuthGuard";
import Card from "@/components/ui/Card";
import Button from "@/components/ui/Button";
import Spinner from "@/components/ui/Spinner";
import Input from "@/components/ui/Input";
import ImageField from "@/components/ui/ImageField";
import MediaGalleryField from "@/components/ui/MediaGalleryField";
import { answerHasContent, answerMedia, normalizeExamQuestions, questionHasContent, questionMedia, type AssessmentMedia } from "@/lib/assessmentMedia";
import api from "@/lib/api";
import { useRouter } from "next/navigation";
import { ArrowLeft, Plus, Trash2, Edit2, Check, X, Image as ImageIcon, Sparkles } from "lucide-react";

interface Question {
  question: string;
  answers: string[];
  correctAnswer: string;
  correctAnswerIndex?: number;
  explanation?: string;
  hint?: string;
  image?: string;
  imageTitle?: string;
  media?: AssessmentMedia[];
  answerMedia?: AssessmentMedia[][];
}

interface Quiz {
  _id: string;
  title: string;
  description?: string;
  time?: number | string;
  numberOfQuestions?: number;
  grade?: string | string[];
  level?: string;
  difficulty?: string;
  instructor?: string;
  program?: string;
  tags?: string[];
  image?: string;
  instructions?: string[];
  contest?: boolean;
  featured?: boolean;
  publish?: boolean;
  attemptsAllowed?: number;
  allowQuizReview?: boolean;
  displayScores?: boolean;
  showFeedbackForm?: boolean;
  shuffleQuestions?: boolean;
  mode?: "exam" | "practice" | "both";
  hintsEnabled?: boolean;
  questions?: Question[];
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

const arr = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string" && v) return [v];
  return [];
};

const mediaUrls = (media: AssessmentMedia[] | undefined): string[] =>
  (media || []).map((item) => item.url.trim()).filter(Boolean);

function assertQuestionMediaSaved(expected: Question, saved: Question): void {
  const savedQuestionMedia = new Set(mediaUrls(saved.media));
  if (mediaUrls(expected.media).some((url) => !savedQuestionMedia.has(url))) {
    throw new Error("The question was returned without all of its images. It remains open so you can save it again.");
  }

  const optionCount = Math.max(expected.answers.length, expected.answerMedia?.length || 0);
  for (let index = 0; index < optionCount; index += 1) {
    const savedUrls = new Set(mediaUrls(saved.answerMedia?.[index]));
    if (mediaUrls(expected.answerMedia?.[index]).some((url) => !savedUrls.has(url))) {
      throw new Error(`Option ${String.fromCharCode(65 + index)} was returned without all of its images. It remains open so you can save it again.`);
    }
  }
}

export default function QuizDetailsPage() {
  const router = useRouter();
  const [quiz, setQuiz] = useState<Quiz | null>(null);
  const [loading, setLoading] = useState(true);
  const [editingMeta, setEditingMeta] = useState(false);
  const [metaForm, setMetaForm] = useState<Record<string, unknown>>({});
  const [saving, setSaving] = useState(false);
  const [questionError, setQuestionError] = useState("");
  const [questionNotice, setQuestionNotice] = useState("");

  const [generatingAI, setGeneratingAI] = useState(false);
  const [aiResult, setAiResult] = useState<{
    hintsGenerated: number; explanationsGenerated: number;
    hintsMissing: number; explanationsMissing: number; warning?: string;
  } | null>(null);

  const [editingQ, setEditingQ] = useState<number | null>(null);
  const [editingUploads, setEditingUploads] = useState<Set<string>>(() => new Set());
  const [newQuestionUploads, setNewQuestionUploads] = useState<Set<string>>(() => new Set());
  const blankQuestion = (): Question => ({ question: "", answers: ["", "", "", ""], correctAnswer: "", correctAnswerIndex: -1, explanation: "", hint: "", media: [], answerMedia: [[], [], [], []] });
  const [qForm, setQForm] = useState<Question>(blankQuestion());
  const [addingQ, setAddingQ] = useState(false);
  const [newQ, setNewQ] = useState<Question>(blankQuestion());

  const load = async () => {
    const id = localStorage.getItem("id");
    if (!id) { router.push("/assessment"); return; }
    setLoading(true);
    try {
      const res = await api.get(`/all-exams/${id}`, { params: { fresh: Date.now() } });
      const exam = res.data.exam as Quiz;
      setQuiz({ ...exam, questions: normalizeExamQuestions(exam.questions) as unknown as Question[] });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const startMetaEdit = () => {
    if (!quiz) return;
    setMetaForm({
      title:            quiz.title || "",
      description:      quiz.description || "",
      time:             quiz.time || "",
      numberOfQuestions: quiz.numberOfQuestions || "",
      grade:            arr(quiz.grade).join(", "),
      level:            quiz.level || "",
      difficulty:       quiz.difficulty || "",
      instructor:       quiz.instructor || "",
      program:          quiz.program || "",
      tags:             arr(quiz.tags).join(", "),
      image:            quiz.image || "",
      // One per line in the editor, stored as an array
      instructions:     arr(quiz.instructions).join("\n"),
      mode:             quiz.mode || "exam",
      hintsEnabled:     quiz.hintsEnabled !== false,
      contest:          !!quiz.contest,
      featured:         !!quiz.featured,
      publish:          !!quiz.publish,
      attemptsAllowed:  quiz.attemptsAllowed ?? 1,   // 0 is kept, not coerced
      allowQuizReview:  !!quiz.allowQuizReview,
      displayScores:    !!quiz.displayScores,
      showFeedbackForm: !!quiz.showFeedbackForm,
      shuffleQuestions: !!quiz.shuffleQuestions,
    });
    setEditingMeta(true);
  };

  const saveMeta = async () => {
    if (!quiz) return;
    setSaving(true);
    try {
      const split = (v: unknown) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);
      await api.put(`/update-exam/${quiz._id}`, {
        title:            metaForm.title,
        description:      metaForm.description,
        time:             metaForm.time || null,
        numberOfQuestions: metaForm.numberOfQuestions ? Number(metaForm.numberOfQuestions) : null,
        grade:            split(metaForm.grade),
        level:            metaForm.level || null,
        difficulty:       metaForm.difficulty || null,
        instructor:       metaForm.instructor || null,
        program:          metaForm.program || null,
        tags:             split(metaForm.tags),
        image:            metaForm.image || null,
        instructions:     String(metaForm.instructions || "")
                            .split("\n").map((s) => s.trim()).filter(Boolean),
        mode:             metaForm.mode || "exam",
        hintsEnabled:     metaForm.hintsEnabled,
        contest:          metaForm.contest,
        featured:         metaForm.featured,
        publish:          metaForm.publish,
        // 0 is a real choice: no limit. Only a blank box falls back to 1.
        attemptsAllowed:  String(metaForm.attemptsAllowed ?? "").trim() === ""
                            ? 1 : Number(metaForm.attemptsAllowed) || 0,
        allowQuizReview:  metaForm.allowQuizReview,
        displayScores:    metaForm.displayScores,
        showFeedbackForm: metaForm.showFeedbackForm,
        shuffleQuestions: metaForm.shuffleQuestions,
      });
      await load();
      setEditingMeta(false);
    } finally {
      setSaving(false);
    }
  };

  const startQEdit = (i: number) => {
    if (editingUploads.size > 0 || newQuestionUploads.size > 0) {
      setQuestionError("Wait for every image upload to finish before opening another question.");
      return;
    }
    const q = quiz?.questions?.[i];
    if (!q) return;
    const answers = [...(q.answers || ["", "", "", ""])]
    setQForm({ ...q, answers, media: questionMedia(q as unknown as Record<string, unknown>),
      answerMedia: answerMedia(q as unknown as Record<string, unknown>, answers.length) });
    setEditingUploads(new Set());
    setEditingQ(i);
  };

  const trackUpload = (setter: Dispatch<SetStateAction<Set<string>>>, key: string, uploading: boolean) => {
    setter((previous) => {
      const next = new Set(previous);
      if (uploading) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const saveQ = async () => {
    if (!quiz || editingQ === null) return;
    setQuestionError("");
    setQuestionNotice("");
    if (editingUploads.size > 0) return setQuestionError("Wait for every image upload to finish before saving this question.");
    if (!questionHasContent(qForm as unknown as Record<string, unknown>)) return setQuestionError("Add question text or at least one question image.");
    const answerCount = qForm.answers.filter((answer, index) => answerHasContent(answer, qForm.answerMedia?.[index])).length;
    if (answerCount < 2 || (qForm.correctAnswerIndex ?? -1) < 0) return setQuestionError("Add at least two text or image options and select the correct option.");
    setSaving(true);
    try {
      const questions = [...(quiz.questions || [])];
      const expected = normalizeExamQuestions([{ ...qForm, image: qForm.media?.[0]?.url || "", imageTitle: qForm.media?.[0]?.title || "" }])[0] as unknown as Question;
      questions[editingQ] = expected;
      const response = await api.put(`/update-exam/${quiz._id}`, { questions });
      const saved = normalizeExamQuestions(response.data?.exam?.questions) as unknown as Question[];
      if (saved.length !== questions.length) throw new Error(`Expected ${questions.length} questions but the database returned ${saved.length}.`);
      assertQuestionMediaSaved(expected, saved[editingQ]);
      setQuiz({ ...response.data.exam, questions: saved });
      setEditingQ(null);
      setQuestionNotice(`Question saved. This assessment has ${saved.length} question${saved.length === 1 ? "" : "s"}.`);
    } catch (error) {
      setQuestionError((error as { response?: { data?: { error?: string } }; message?: string })?.response?.data?.error || (error as Error)?.message || "The question could not be saved.");
    } finally {
      setSaving(false);
    }
  };

  const deleteQ = async (i: number) => {
    if (!quiz) return;
    if (editingUploads.size > 0 || newQuestionUploads.size > 0) {
      setQuestionError("Wait for every image upload to finish before deleting a question.");
      return;
    }
    if (!confirm("Delete this question?")) return;
    const questions = [...(quiz.questions || [])];
    questions.splice(i, 1);
    await api.put(`/update-exam/${quiz._id}`, { questions });
    await load();
  };

  const addQuestion = async () => {
    if (!quiz) return;
    setQuestionError("");
    setQuestionNotice("");
    if (newQuestionUploads.size > 0) return setQuestionError("Wait for every image upload to finish before saving this question.");
    if (!questionHasContent(newQ as unknown as Record<string, unknown>)) return setQuestionError("Add question text or at least one question image.");
    const answerCount = newQ.answers.filter((answer, index) => answerHasContent(answer, newQ.answerMedia?.[index])).length;
    if (answerCount < 2 || (newQ.correctAnswerIndex ?? -1) < 0) return setQuestionError("Add at least two text or image options and select the correct option.");
    setSaving(true);
    try {
      const expected = normalizeExamQuestions([{ ...newQ, image: newQ.media?.[0]?.url || "", imageTitle: newQ.media?.[0]?.title || "" }])[0] as unknown as Question;
      const questions = [...(quiz.questions || []), expected];
      const response = await api.put(`/update-exam/${quiz._id}`, { questions });
      const saved = normalizeExamQuestions(response.data?.exam?.questions) as unknown as Question[];
      if (saved.length !== questions.length) throw new Error(`Expected ${questions.length} questions but the database returned ${saved.length}.`);
      assertQuestionMediaSaved(expected, saved[saved.length - 1]);
      setQuiz({ ...response.data.exam, questions: saved });
      setNewQ(blankQuestion());
      setNewQuestionUploads(new Set());
      setAddingQ(false);
      setQuestionNotice(`Question saved. This assessment now has ${saved.length} questions.`);
    } catch (error) {
      setQuestionError((error as { response?: { data?: { error?: string } }; message?: string })?.response?.data?.error || (error as Error)?.message || "The question could not be saved.");
    } finally {
      setSaving(false);
    }
  };

  const generateAIContent = async () => {
    if (!quiz) return;
    if (!confirm("Generate and save any missing hints and explanations for this quiz?")) return;
    setGeneratingAI(true);
    setAiResult(null);
    try {
      const res = await api.post(`/generate-practice-content/${quiz._id}`);
      setAiResult(res.data);
      await load();
    } catch (e: unknown) {
      const msg = (e as { response?: { data?: { error?: string } } })?.response?.data?.error || "Generation failed";
      alert(msg);
    } finally {
      setGeneratingAI(false);
    }
  };

  const setM = (k: string, v: unknown) => setMetaForm((f) => ({ ...f, [k]: v }));

  if (loading) return (
    <AuthGuard><DashboardShell title="Quiz Details"><Spinner text="Loading quiz..." /></DashboardShell></AuthGuard>
  );
  if (!quiz) return null;

  const gradeDisplay = arr(quiz.grade).join(", ");

  return (
    <AuthGuard>
      <DashboardShell title={quiz.title}>
        <div className="space-y-5 max-w-3xl">
          <Button variant="ghost" size="sm" onClick={() => router.push("/assessment")}>
            <ArrowLeft size={14} /> Back to assessments
          </Button>

          {/* Meta card */}
          <Card
            title="Quiz details"
            action={
              !editingMeta ? (
                <Button variant="ghost" size="sm" onClick={startMetaEdit}><Edit2 size={13} /> Edit</Button>
              ) : (
                <div className="flex gap-2">
                  <Button size="sm" onClick={saveMeta} disabled={saving}><Check size={13} /> {saving ? "Saving..." : "Save"}</Button>
                  <Button variant="ghost" size="sm" onClick={() => setEditingMeta(false)}><X size={13} /> Cancel</Button>
                </div>
              )
            }
          >
            {editingMeta ? (
              <div className="space-y-4">
                <Input label="Title" value={String(metaForm.title || "")} onChange={(e) => setM("title", e.target.value)} />
                <div className="flex flex-col gap-1">
                  <label className="text-sm font-medium text-ink">Description</label>
                  <textarea value={String(metaForm.description || "")} onChange={(e) => setM("description", e.target.value)}
                    rows={3} className="w-full border border-border rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-1 focus:ring-primary/30 resize-none" />
                </div>

                {/* Instructions the student sees on the overview page before
                    starting. One per line. Leave empty and they get a generic
                    set of house rules instead. */}
                <div className="flex flex-col gap-1">
                  <label className="text-sm font-medium text-ink">
                    Instructions <span className="text-muted font-normal text-xs">(one per line)</span>
                  </label>
                  <textarea
                    value={String(metaForm.instructions || "")}
                    onChange={(e) => setM("instructions", e.target.value)}
                    rows={5}
                    placeholder={"Answer all 30 questions.\nCalculators are not allowed.\nYou cannot return to a previous question."}
                    className="w-full border border-border rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-1 focus:ring-primary/30 resize-y"
                  />
                  <p className="text-xs text-muted">
                    Shown as a numbered list before the student starts. If you leave this blank,
                    a generic set of instructions is shown instead.
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <Input label="Time (minutes)" type="number" value={String(metaForm.time || "")} onChange={(e) => setM("time", e.target.value)} />
                  <Input label="Number of questions" type="number" value={String(metaForm.numberOfQuestions || "")} onChange={(e) => setM("numberOfQuestions", e.target.value)} />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <Input label="Grade (comma-separated)" value={String(metaForm.grade || "")} onChange={(e) => setM("grade", e.target.value)} placeholder="7, 8, 9" />
                  <Input label="Level" value={String(metaForm.level || "")} onChange={(e) => setM("level", e.target.value)} placeholder="JHS, SHS..." />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <Input label="Difficulty" value={String(metaForm.difficulty || "")} onChange={(e) => setM("difficulty", e.target.value)} placeholder="Easy, Medium, Hard" />
                  <Input label="Attempts allowed" type="number" hint="0 means they can retake it as often as they like" value={String(metaForm.attemptsAllowed ?? 1)} onChange={(e) => setM("attemptsAllowed", e.target.value)} />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <Input label="Instructor" value={String(metaForm.instructor || "")} onChange={(e) => setM("instructor", e.target.value)} />
                  <Input label="Program" value={String(metaForm.program || "")} onChange={(e) => setM("program", e.target.value)} />
                </div>
                <Input label="Tags (comma-separated)" value={String(metaForm.tags || "")} onChange={(e) => setM("tags", e.target.value)} placeholder="Math, Science..." />
                <ImageField label="Cover image" value={String(metaForm.image || "")} onChange={(url) => setM("image", url)} />
                {/* Mode selector */}
                <div className="space-y-1">
                  <label className="text-sm font-medium text-ink">Content mode</label>
                  <select
                    value={String(metaForm.mode || "exam")}
                    onChange={(e) => setM("mode", e.target.value)}
                    className="w-full border border-border rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-1 focus:ring-primary/30"
                  >
                    <option value="exam">Exam — structured assessment, strict conditions</option>
                    <option value="practice">Practice — adaptive session with feedback and hints</option>
                    <option value="both">Both — serves as exam and practice content</option>
                  </select>
                  <p className="text-xs text-muted">
                    Practice mode activates spacing, formative feedback, and the hint system for students.
                  </p>
                </div>

                <div className="grid grid-cols-2 gap-x-6 gap-y-2 pt-1">
                  {([
                    ["contest", "Contest mode"],
                    ["featured", "Featured"],
                    ["publish", "Published"],
                    ["hintsEnabled", "Hints enabled (practice mode)"],
                    ["allowQuizReview", "Allow quiz review"],
                    ["displayScores", "Display scores"],
                    ["showFeedbackForm", "Show feedback form"],
                    ["shuffleQuestions", "Shuffle questions"],
                  ] as [string, string][]).map(([k, label]) => (
                    <label key={k} className="flex items-center gap-2 cursor-pointer">
                      <input type="checkbox" checked={!!metaForm[k]} onChange={(e) => setM(k, e.target.checked)}
                        className="w-4 h-4 rounded border-border accent-primary" />
                      <span className="text-sm text-ink">{label}</span>
                    </label>
                  ))}
                </div>
              </div>
            ) : (
              <div className="space-y-5">
                <dl className="grid sm:grid-cols-2 gap-x-8 gap-y-4">
                  {([
                    ["Title", quiz.title],
                    ["Description", quiz.description],
                    ["Time", quiz.time ? `${quiz.time} min` : null],
                    ["Number of questions", quiz.numberOfQuestions],
                    ["Grade", gradeDisplay || null],
                    ["Level", quiz.level],
                    ["Difficulty", quiz.difficulty],
                    ["Instructor", quiz.instructor],
                    ["Program", quiz.program],
                    ["Attempts allowed", Number(quiz.attemptsAllowed) > 0 ? quiz.attemptsAllowed : "No limit"],
                    ["Status", quiz.publish ? "Published" : "Draft"],
                    ["Mode", quiz.mode === "practice" ? "Practice" : quiz.mode === "both" ? "Exam + Practice" : "Exam"],
                    ["Hints in practice", quiz.hintsEnabled !== false ? "Enabled" : "Disabled"],
                    ["Contest mode", quiz.contest ? "Yes" : "No"],
                    ["Featured", quiz.featured ? "Yes" : "No"],
                    ["Allow quiz review", quiz.allowQuizReview ? "Yes" : "No"],
                    ["Display scores", quiz.displayScores ? "Yes" : "No"],
                    ["Show feedback form", quiz.showFeedbackForm ? "Yes" : "No"],
                    ["Shuffle questions", quiz.shuffleQuestions ? "Yes" : "No"],
                    ["Created", quiz.createdAt ? new Date(quiz.createdAt).toLocaleString() : null],
                    ["Updated", quiz.updatedAt ? new Date(quiz.updatedAt).toLocaleString() : null],
                  ] as [string, unknown][]).filter(([, v]) => v !== undefined && v !== null && v !== "").map(([label, value]) => (
                    <div key={label as string}>
                      <dt className="text-xs text-muted uppercase tracking-wide font-medium">{label}</dt>
                      <dd className="mt-0.5 text-sm text-ink">{String(value)}</dd>
                    </div>
                  ))}
                </dl>

                {/* What students actually see before starting, so you can check
                    it without opening the editor. */}
                <div>
                  <p className="text-xs text-muted uppercase tracking-wide font-medium mb-2">
                    Instructions shown to students
                  </p>
                  {arr(quiz.instructions).length > 0 ? (
                    <ol className="space-y-1.5 list-decimal list-inside">
                      {arr(quiz.instructions).map((line: string, i: number) => (
                        <li key={i} className="text-sm text-ink">{line}</li>
                      ))}
                    </ol>
                  ) : (
                    <p className="text-sm text-muted">
                      None set, so students see a generic set of house rules. Tap Edit to write
                      instructions for this assessment.
                    </p>
                  )}
                </div>

                {quiz.image && (
                  <div>
                    <p className="text-xs text-muted uppercase tracking-wide font-medium mb-2">Image</p>
                    <img src={quiz.image} alt="Quiz" className="w-48 h-32 object-cover rounded-xl border border-border" />
                  </div>
                )}

                {quiz.tags && quiz.tags.length > 0 && (
                  <div>
                    <p className="text-xs text-muted uppercase tracking-wide font-medium mb-2">Tags</p>
                    <div className="flex flex-wrap gap-2">
                      {quiz.tags.map((t) => (
                        <span key={t} className="px-2.5 py-1 rounded-lg text-xs bg-surface text-muted border border-border">{t}</span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </Card>

          {/* Questions */}
          <Card
            title={`${quiz.questions?.length ?? 0} question${quiz.questions?.length !== 1 ? "s" : ""}`}
            action={!addingQ && (
              <div className="flex items-center gap-2">
                {(quiz.mode === "practice" || quiz.mode === "both") && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={generateAIContent}
                    disabled={generatingAI}
                    title="Pre-generate explanations and hints so students don't trigger API calls during practice"
                  >
                    <Sparkles size={13} />
                    {generatingAI ? "Generating..." : "Generate AI content"}
                  </Button>
                )}
                <Button size="sm" disabled={saving || editingUploads.size > 0 || newQuestionUploads.size > 0}
                  onClick={() => { setAddingQ(true); setNewQuestionUploads(new Set()); setQuestionError(""); setQuestionNotice(""); }}><Plus size={13} /> New question</Button>
              </div>
            )}
          >
            {aiResult && (
              <div className="mb-4 px-4 py-3 rounded-xl bg-teal-50 border border-teal-200 text-sm text-teal-800 flex items-center justify-between">
                <span>
                  Saved <strong>{aiResult.hintsGenerated}</strong> hints and <strong>{aiResult.explanationsGenerated}</strong> explanations.
                  {(aiResult.hintsMissing > 0 || aiResult.explanationsMissing > 0) && (
                    <span className="block mt-1">Still missing {aiResult.hintsMissing} hints and {aiResult.explanationsMissing} explanations. {aiResult.warning}</span>
                  )}
                </span>
                <button onClick={() => setAiResult(null)} className="text-teal-500 hover:text-teal-700 ml-4"><X size={14} /></button>
              </div>
            )}
            <div className="space-y-4">
              {quiz.questions?.map((q, i) => (
                <div key={i} className="border border-border rounded-xl overflow-hidden">
                  <div className="bg-surface px-4 py-3 flex items-start justify-between gap-4">
                    <div className="flex-1">
                      <span className="text-sm font-medium text-ink">{i + 1}. {q.question.replace(/<[^>]+>/g, " ").trim()}</span>
                      {questionMedia(q as unknown as Record<string, unknown>).length > 0 && <div className="mt-2 grid grid-cols-2 sm:grid-cols-4 gap-2">
                        {questionMedia(q as unknown as Record<string, unknown>).map((item, mi) => <img key={`${item.url}-${mi}`} src={item.url}
                          alt={item.alt || item.title || ""} className="h-24 w-full rounded-lg object-contain border border-border" />)}
                      </div>}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {editingQ === i ? (
                        <>
                          <Button size="sm" onClick={saveQ} disabled={saving || editingUploads.size > 0}
                            title={editingUploads.size > 0 ? "Wait for image uploads to finish" : "Save question"}>
                            {saving ? "..." : editingUploads.size > 0 ? "Uploading..." : <Check size={12} />}
                          </Button>
                          <Button variant="ghost" size="sm" disabled={saving || editingUploads.size > 0}
                            onClick={() => { setEditingQ(null); setEditingUploads(new Set()); }}><X size={12} /></Button>
                        </>
                      ) : (
                        <>
                          <button disabled={saving || editingUploads.size > 0 || newQuestionUploads.size > 0}
                            onClick={() => startQEdit(i)} className="p-1.5 text-muted hover:text-ink rounded disabled:opacity-40"><Edit2 size={13} /></button>
                          <button disabled={saving || editingUploads.size > 0 || newQuestionUploads.size > 0}
                            onClick={() => deleteQ(i)} className="p-1.5 text-muted hover:text-red-600 rounded disabled:opacity-40"><Trash2 size={13} /></button>
                        </>
                      )}
                    </div>
                  </div>

                  {editingQ === i ? (
                    <div className="p-4 space-y-3">
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-muted">Question</label>
                        <textarea value={qForm.question} onChange={(e) => setQForm({ ...qForm, question: e.target.value })} rows={2}
                          className="w-full border border-border rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-1 focus:ring-primary/30 resize-none" />
                      </div>
                      <MediaGalleryField compact label="Question images" value={qForm.media || []}
                        onChange={(media) => setQForm((previous) => ({ ...previous, media }))}
                        onUploadingChange={(uploading) => trackUpload(setEditingUploads, "question", uploading)} />
                      {qForm.answers.map((ans, ai) => (
                        <div key={ai} className="space-y-1">
                          <label className="text-xs font-medium text-muted">Option {ai + 1}</label>
                          <input value={ans} onChange={(e) => setQForm((previous) => ({ ...previous,
                            answers: previous.answers.map((answer, index) => index === ai ? e.target.value : answer) }))}
                            className="w-full border border-border rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-1 focus:ring-primary/30" />
                          <MediaGalleryField compact label={`Images for option ${String.fromCharCode(65 + ai)}`}
                            value={qForm.answerMedia?.[ai] || []} onChange={(media) => {
                              setQForm((previous) => { const next = [...(previous.answerMedia || previous.answers.map(() => []))]; next[ai] = media; return { ...previous, answerMedia: next }; });
                            }} onUploadingChange={(uploading) => trackUpload(setEditingUploads, `answer-${ai}`, uploading)} />
                        </div>
                      ))}
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-muted">Correct answer</label>
                        <select value={String(qForm.correctAnswerIndex ?? -1)} onChange={(e) => setQForm((previous) => ({ ...previous, correctAnswerIndex: Number(e.target.value), correctAnswer: previous.answers[Number(e.target.value)] || "" }))}
                          className="w-full border border-border rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-1 focus:ring-primary/30">
                          <option value="-1">Select correct answer</option>
                          {qForm.answers.map((answer, index) => answerHasContent(answer, qForm.answerMedia?.[index])
                            ? <option key={index} value={index}>{answer.replace(/<[^>]+>/g, "").trim() || `Image option ${String.fromCharCode(65 + index)}`}</option> : null)}
                        </select>
                      </div>
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-muted">Explanation (shown after answering in practice mode)</label>
                        <textarea value={qForm.explanation || ""} onChange={(e) => setQForm({ ...qForm, explanation: e.target.value })} rows={2}
                          className="w-full border border-border rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-1 focus:ring-primary/30 resize-none" />
                      </div>
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-muted">Hint (shown after 2 wrong attempts — do not reveal the answer)</label>
                        <textarea value={qForm.hint || ""} onChange={(e) => setQForm({ ...qForm, hint: e.target.value })} rows={2}
                          placeholder="Guide the student toward the reasoning without giving the answer..."
                          className="w-full border border-border rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-1 focus:ring-primary/30 resize-none" />
                      </div>
                    </div>
                  ) : (
                    <div className="px-4 py-3 space-y-1">
                      {q.answers.map((a, ai) => (
                        <div key={ai} className={`flex items-start gap-2 text-sm py-2 px-2 rounded-lg ${ai === q.correctAnswerIndex ? "bg-emerald-50 text-emerald-800 font-medium" : "text-muted"}`}>
                          <span className="w-5 h-5 rounded-full border border-current flex items-center justify-center text-xs shrink-0">{String.fromCharCode(65 + ai)}</span>
                          <div className="flex-1 min-w-0 space-y-2">
                            {a.replace(/<[^>]+>/g, " ").trim() && <span className="block">{a.replace(/<[^>]+>/g, " ").trim()}</span>}
                            {(q.answerMedia?.[ai] || []).length > 0 && <div className="flex flex-wrap gap-2">
                              {(q.answerMedia?.[ai] || []).map((item, imageIndex) => <img key={`${item.url}-${imageIndex}`}
                                src={item.url} alt={item.alt || item.title || `Option ${String.fromCharCode(65 + ai)} image ${imageIndex + 1}`}
                                title={item.title || item.alt || ""}
                                className="h-16 w-24 rounded-lg border border-border bg-white object-contain" />)}
                            </div>}
                          </div>
                          {ai === q.correctAnswerIndex && <Check size={12} className="ml-auto" />}
                        </div>
                      ))}
                      {q.explanation && (
                        <p className="text-xs text-muted mt-2 pt-2 border-t border-border italic">{q.explanation}</p>
                      )}
                      {q.hint && (
                        <p className="text-sm text-amber-800 mt-2 pt-2 border-t border-border">
                          <strong>Hint</strong> {q.hint}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              ))}

              {addingQ && (
                <div className="border border-primary/30 rounded-xl p-4 bg-primary-light/20 space-y-3">
                  <p className="text-sm font-semibold text-ink">New question</p>
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-muted">Question text</label>
                    <textarea value={newQ.question} onChange={(e) => setNewQ({ ...newQ, question: e.target.value })} rows={2}
                      placeholder="Type the question..."
                      className="w-full border border-border rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-1 focus:ring-primary/30 resize-none" />
                  </div>
                  <MediaGalleryField compact label="Question images" value={newQ.media || []}
                    onChange={(media) => setNewQ((previous) => ({ ...previous, media }))}
                    onUploadingChange={(uploading) => trackUpload(setNewQuestionUploads, "question", uploading)} />
                  {newQ.answers.map((a, ai) => (
                    <div key={ai} className="space-y-1">
                      <label className="text-xs font-medium text-muted">Option {ai + 1}</label>
                      <input value={a} onChange={(e) => setNewQ((previous) => ({ ...previous,
                        answers: previous.answers.map((answer, index) => index === ai ? e.target.value : answer) }))}
                        className="w-full border border-border rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-1 focus:ring-primary/30" />
                      <MediaGalleryField compact label={`Images for option ${String.fromCharCode(65 + ai)}`}
                        value={newQ.answerMedia?.[ai] || []} onChange={(media) => {
                          setNewQ((previous) => { const next = [...(previous.answerMedia || previous.answers.map(() => []))]; next[ai] = media; return { ...previous, answerMedia: next }; });
                        }} onUploadingChange={(uploading) => trackUpload(setNewQuestionUploads, `answer-${ai}`, uploading)} />
                    </div>
                  ))}
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-muted">Correct answer</label>
                    <select value={String(newQ.correctAnswerIndex ?? -1)} onChange={(e) => setNewQ((previous) => ({ ...previous, correctAnswerIndex: Number(e.target.value), correctAnswer: previous.answers[Number(e.target.value)] || "" }))}
                      className="w-full border border-border rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-1 focus:ring-primary/30">
                      <option value="-1">Select correct option</option>
                      {newQ.answers.map((answer, index) => answerHasContent(answer, newQ.answerMedia?.[index])
                        ? <option key={index} value={index}>{answer.replace(/<[^>]+>/g, "").trim() || `Image option ${String.fromCharCode(65 + index)}`}</option> : null)}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-muted">Explanation (optional — shown after answering in practice mode)</label>
                    <textarea value={newQ.explanation || ""} onChange={(e) => setNewQ({ ...newQ, explanation: e.target.value })} rows={2}
                      className="w-full border border-border rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-1 focus:ring-primary/30 resize-none" />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-muted">Hint (optional — shown after 2 wrong attempts, do not reveal the answer)</label>
                    <textarea value={newQ.hint || ""} onChange={(e) => setNewQ({ ...newQ, hint: e.target.value })} rows={2}
                      placeholder="Guide the student toward the reasoning without giving the answer..."
                      className="w-full border border-border rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-1 focus:ring-primary/30 resize-none" />
                  </div>
                  <div className="flex gap-2 pt-2">
                    <Button size="sm" onClick={addQuestion} disabled={saving || newQuestionUploads.size > 0}>
                      {saving ? "Saving question..." : newQuestionUploads.size > 0 ? "Uploading images..." : "Save question"}
                    </Button>
                    <Button variant="ghost" size="sm" disabled={saving || newQuestionUploads.size > 0}
                      onClick={() => { setAddingQ(false); setNewQuestionUploads(new Set()); }}>Cancel</Button>
                  </div>
                </div>
              )}
              {questionError && <p className="text-sm text-danger bg-red-50 border border-red-200 rounded-xl px-4 py-3">{questionError}</p>}
              {questionNotice && <p className="text-sm text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-xl px-4 py-3">{questionNotice}</p>}
            </div>
          </Card>
        </div>
      </DashboardShell>
    </AuthGuard>
  );
}
