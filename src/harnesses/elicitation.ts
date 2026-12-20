/** MCP-style elicitation form schema -> Roots questions. Shared by Codex (mcpServer/elicitation/request) and ACP (elicitation/create). */
import type { AgentQuestion, QuestionAnswers } from "../core/types.ts";

export interface QuestionSet {
  questions: AgentQuestion[];
  /** Typed answers back to the form's content object. */
  content(answers: QuestionAnswers): Record<string, unknown>;
}
/** MCP form schema -> questions, plus the converter that returns correctly typed values. */
export function elicitationQuestions(schema: any): QuestionSet {
  const props: Record<string, any> = schema?.properties ?? {};
  const required = new Set<string>(schema?.required ?? []);
  const questions: AgentQuestion[] = [];
  const conv: Record<string, (a: string[]) => unknown> = {};
  for (const [key, p] of Object.entries(props)) {
    const base = { id: key, text: String(p?.description ?? p?.title ?? key), header: typeof p?.title === "string" ? p.title : undefined, required: required.has(key) };
    // value by label, for enum-like fields
    const byLabel = new Map<string, string>();
    const optsFrom = (opts: { value: string; title?: string }[]) => opts.map((o) => { const label = o.title ?? o.value; byLabel.set(label, o.value); return { label, description: o.title && o.title !== o.value ? o.value : undefined }; });
    if (p?.type === "array") {
      const items = p.items ?? {};
      const titled: any[] | undefined = Array.isArray(items.anyOf) ? items.anyOf : Array.isArray(items.oneOf) ? items.oneOf : undefined;
      const options = optsFrom(titled ? titled.map((o: any) => ({ value: o.const, title: o.title })) : (items.enum ?? []).map((v: string) => ({ value: v })));
      questions.push({ ...base, options, multiSelect: true });
      conv[key] = (a) => a.map((l) => byLabel.get(l) ?? l);
    } else if (p?.type === "boolean") {
      questions.push({ ...base, options: [{ label: "Yes" }, { label: "No" }] });
      conv[key] = (a) => /^(yes|true|y|1)$/i.test(a[0] ?? "");
    } else if (p?.type === "string" && (Array.isArray(p.enum) || Array.isArray(p.oneOf))) {
      const options = Array.isArray(p.oneOf)
        ? optsFrom(p.oneOf.map((o: any) => ({ value: o.const, title: o.title })))
        : optsFrom((p.enum as string[]).map((v, i) => ({ value: v, title: p.enumNames?.[i] })));
      questions.push({ ...base, options });
      conv[key] = (a) => byLabel.get(a[0] ?? "") ?? a[0];
    } else if (p?.type === "number" || p?.type === "integer") {
      questions.push({ ...base, options: [], allowText: true });
      conv[key] = (a) => { const n = Number(a[0]); return a[0] !== undefined && a[0] !== "" && Number.isFinite(n) ? n : undefined; };
    } else {
      questions.push({ ...base, options: [], allowText: true });
      conv[key] = (a) => a[0];
    }
    if (questions.at(-1)!.options.length) questions.at(-1)!.allowText = false;
  }
  return {
    questions,
    content(answers) {
      const out: Record<string, unknown> = {};
      for (const [k, f] of Object.entries(conv)) {
        const a = answers[k];
        if (!a?.length) continue;
        const v = f(a);
        if (v !== undefined) out[k] = v;
      }
      return out;
    },
  };
}
