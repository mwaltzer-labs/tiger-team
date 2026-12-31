import { applyEnhancementScript } from "./apply-script.ts";
import { renderDocument, sectionHeaderHtml } from "./page.ts";
import { escapeHtml } from "./escape-html.ts";
import type {
  ApplyChrome,
  ApplyExpiry,
  ApplyFeedback,
  ApplyHiddenField,
  ApplyLineField,
  ApplyLink,
  ApplyNavigation,
  ApplyOptionsField,
  ApplyRecovery,
  ApplyReviewAction,
  ApplyReviewAnswer,
  ApplyScreenInput,
  ApplySentState,
  ApplySubmitAction,
  ApplyTextField,
} from "./apply-types.ts";
import * as Match from "effect/Match";

function assertScreen(screen: number, total: number): void {
  if (!Number.isInteger(screen) || !Number.isInteger(total) || total < 1 || screen < 1 || screen > total) {
    throw new RangeError("Invalid application screen");
  }
}

function assertTextLimits(field: ApplyTextField): void {
  if (
    !Number.isInteger(field.maxWords) ||
    field.maxWords < 1 ||
    !Number.isInteger(field.characterCap) ||
    field.characterCap < 1
  ) {
    throw new RangeError("Invalid text field limits");
  }

  if (field.rows !== undefined && (!Number.isInteger(field.rows) || field.rows < 1)) {
    throw new RangeError("Invalid text field rows");
  }
}

function assertOptions(field: ApplyOptionsField): void {
  if (field.options.length === 0 || field.options.length > 26) {
    throw new RangeError("Invalid application options");
  }
}

function safeUrl(value: string): string {
  if (value.length === 0 || /[\p{Cc}\p{Cf}\s\\]/u.test(value)) {
    throw new Error("Unsafe application URL");
  }

  if (value.startsWith("//")) {
    throw new Error("Unsafe application URL");
  }

  if (value.startsWith("/") || /^https?:\/\//iu.test(value)) {
    return value;
  }

  throw new Error("Unsafe application URL");
}

function submitAttributes(action: ApplySubmitAction): string {
  return action.submit === undefined
    ? ""
    : ` name="${escapeHtml(action.submit.name)}" value="${escapeHtml(action.submit.value)}"`;
}

function hiddenFieldsHtml(fields: readonly ApplyHiddenField[] | undefined): string {
  if (fields === undefined || fields.length === 0) return "";

  return fields.map(field =>
    `<input type="hidden" name="${escapeHtml(field.name)}" value="${escapeHtml(field.value)}">`,
  ).join("");
}

function stopActionHtml(action: ApplySubmitAction): string {
  return `<button class="stop-action link" type="submit" formaction="${escapeHtml(safeUrl(action.url))}" formnovalidate${submitAttributes(action)}>${escapeHtml(action.label)}</button>`;
}

function feedbackHtml(feedback: ApplyFeedback | undefined): string {
  const error = feedback?.kind === "error"
    ? `<div class="err" id="apply-error" role="alert"><p>${escapeHtml(feedback.message)}</p>${feedback.action ? stopActionHtml(feedback.action) : ""}</div>`
    : `<p class="err" id="apply-error" hidden></p>`;

  const notice = feedback?.kind === "notice"
    ? `<p class="notice" id="apply-notice" role="status">${escapeHtml(feedback.message)}</p>`
    : `<p class="notice" id="apply-notice" hidden></p>`;

  const stop = feedback?.kind !== "stop"
    ? `<div class="stop" id="apply-stop" hidden></div>`
    : feedback.action === undefined
      ? `<div class="stop" id="apply-stop" role="alert">${escapeHtml(feedback.message)}</div>`
      : `<div class="stop" id="apply-stop" role="alert"><p>${escapeHtml(feedback.message)}</p>${stopActionHtml(feedback.action)}</div>`;

  return error + notice + stop;
}

function recoveryAttributes(recovery: ApplyRecovery | undefined): string {
  if (recovery === undefined) return "";

  const answers = escapeHtml(JSON.stringify(recovery.answers));
  const revision = recovery.revision === undefined ? "" : ` data-recovery-revision="${escapeHtml(recovery.revision)}"`;
  const enabled = recovery.enabled === true ? " data-recovery-expired" : "";

  return ` data-recovery-key="${escapeHtml(recovery.key)}"${revision} data-recovery-answers="${answers}"${enabled}`;
}

function expiryHtml(expiry: ApplyExpiry | undefined): string {
  if (expiry === undefined) return "";

  const delay = expiry.delayMs ?? 0;

  if (!Number.isSafeInteger(delay) || delay < 0 || delay > 2_147_483_647) {
    throw new RangeError("Invalid expiry warning delay");
  }

  return `<div class="warn" data-expiry-delay="${delay}"><p id="apply-expiry" role="alert"${delay > 0 ? " hidden" : ""}>${escapeHtml(expiry.warning)}</p><noscript><p>Save your answers before 90 minutes pass. Each save gives you another 90 minutes.</p></noscript><button class="link" type="submit" name="save" formaction="${escapeHtml(safeUrl(expiry.save.url))}" formnovalidate>${escapeHtml(expiry.save.label)}</button></div>`;
}

function textFieldHtml(field: ApplyTextField, answer: string, questionId: string, invalid: boolean): string {
  assertTextLimits(field);
  const rows = field.rows === undefined ? "" : ` rows="${field.rows}"`;
  const ariaInvalid = invalid ? ` aria-invalid="true" autofocus` : "";
  const textareaValue = `\n${escapeHtml(answer)}`;

  return `<div class="field"><textarea id="apply-answer" name="${escapeHtml(field.name)}"${rows} required placeholder="${escapeHtml(field.placeholder)}" aria-labelledby="${questionId}" aria-describedby="apply-help apply-error apply-stop"${ariaInvalid}>${textareaValue}</textarea><p class="hint" id="apply-line-break" data-enhancement hidden><b>${escapeHtml(field.lineBreakHint.key)}</b> ${escapeHtml(field.lineBreakHint.text)}</p></div>`;
}

function lineFieldHtml(field: ApplyLineField, answer: string, questionId: string, invalid: boolean): string {
  if (!Number.isInteger(field.characterCap) || field.characterCap < 1) throw new RangeError("Invalid line field limit");
  const ariaInvalid = invalid ? ` aria-invalid="true" autofocus` : "";

  const typeAttributes = field.inputType === "number"
    ? ` type="number" inputmode="numeric" step="1"${field.range === undefined ? "" : ` min="${field.range.min}" max="${field.range.max}"`}`
    : ` type="text" autocomplete="off"`;

  return `<div class="field"><input class="line" id="apply-answer" name="${escapeHtml(field.name)}"${typeAttributes} maxlength="${field.characterCap}" value="${escapeHtml(answer)}" required placeholder="${escapeHtml(field.placeholder)}" aria-labelledby="${questionId}" aria-describedby="apply-help apply-error apply-stop"${ariaInvalid}></div>`;
}

function optionFieldHtml(field: ApplyOptionsField, answer: string, questionId: string, invalid: boolean): string {
  assertOptions(field);

  const other = field.other;
  const otherText = other !== undefined && answer.startsWith(`${other.value}:`) ? answer.slice(other.value.length + 1) : null;

  const options = field.options.map((option, index) => {
    const letter = String.fromCharCode(65 + index);
    const isOther = other !== undefined && option.value === other.value;
    const checked = option.value === answer || (isOther && otherText !== null) ? " checked" : "";

    const text = isOther
      ? `<input class="line other" type="text" autocomplete="off" name="${escapeHtml(other.name)}" maxlength="${other.characterCap}" value="${escapeHtml(otherText ?? "")}" placeholder="${escapeHtml(other.label)}" aria-label="${escapeHtml(other.label)}">`
      : "";

    return `<label class="opt"><input type="radio" name="${escapeHtml(field.name)}" value="${escapeHtml(option.value)}" required${checked}><span class="key" aria-hidden="true">${letter}</span><span class="lbl">${escapeHtml(option.label)}</span>${text}</label>`;
  }).join("");

  const ariaInvalid = invalid ? ` aria-invalid="true" autofocus` : "";
  const classes = field.options.length > 6 ? "opts compact wide" : field.compact ? "opts compact" : "opts";

  return `<div class="field"><div class="${classes}" role="radiogroup" aria-labelledby="${questionId}" aria-describedby="apply-help apply-error apply-stop"${ariaInvalid}>${options}</div></div>`;
}

function progressHtml(label: string, screen: number, total: number): string {
  const percentage = (screen / total) * 100;

  return `<div class="bar" role="progressbar" aria-label="${escapeHtml(label)}" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${screen}"><div class="fill" data-fill aria-hidden="true" style="width: ${percentage}%"></div></div>`;
}

function stageNavigation(
  navigation: ApplyNavigation,
  action: ApplySubmitAction,
  previousEnabled: boolean,
  nextEnabled: boolean,
): string {
  const previousUrl = navigation.previousUrl === undefined
    ? ""
    : ` formaction="${escapeHtml(safeUrl(navigation.previousUrl))}" formnovalidate`;

  const previousDisabled = previousEnabled ? "" : " disabled";
  const nextDisabled = nextEnabled ? "" : " disabled";

  return `<nav class="stage-nav" aria-label="${escapeHtml(navigation.label)}"><button class="nav-btn" type="submit" data-prev form="apply-form" aria-label="${escapeHtml(navigation.previousLabel)}" aria-disabled="${previousEnabled ? "false" : "true"}"${previousEnabled ? previousUrl : ""}${previousDisabled}><span aria-hidden="true">↑</span></button><button class="nav-btn" type="submit" data-next form="apply-form" aria-label="${escapeHtml(navigation.nextLabel)}" aria-disabled="${nextEnabled ? "false" : "true"}"${nextDisabled}${submitAttributes(action)}><span aria-hidden="true">↓</span></button></nav>`;
}

function stageDocument(
  chrome: ApplyChrome,
  progressLabel: string,
  screen: number,
  total: number,
  formHtml: string,
  navigationHtml: string,
  sectionId = "apply",
  headingId = "t-apply",
  headingHtml = `<h1 class="sr" id="${headingId}">${escapeHtml(chrome.title)}</h1>`,
): string {
  const bodyHtml = `<main class="page stage" id="p-${escapeHtml(sectionId)}" aria-labelledby="${escapeHtml(headingId)}">${progressHtml(progressLabel, screen, total)}${sectionHeaderHtml(chrome.name, chrome.back, "stage")}<div class="pageprint stage-print" aria-hidden="true"></div>${headingHtml}<div class="stage-wrap">${formHtml}</div>${navigationHtml}</main>`;

  return renderDocument(`${chrome.title} | ${chrome.name}`, bodyHtml, applyEnhancementScript);
}

function introHtml(intro: ApplyScreenInput["intro"]): string {
  if (!intro) return "";

  const links = intro.links.map((link) => `<a href="${escapeHtml(safeUrl(link.url))}" target="_blank" rel="noopener noreferrer">${escapeHtml(link.label)}</a>`).join(", ");

  return `<h1 class="q big" id="t-apply">${escapeHtml(intro.title)}</h1><p class="help">${escapeHtml(intro.body)}</p><p class="help">${links}</p>`;
}

export function renderApplyScreen(input: ApplyScreenInput): string {
  assertScreen(input.screen, input.total);
  const actionUrl = safeUrl(input.action.url);
  const isStop = input.feedback?.kind === "stop";
  const questionId = `q${input.screen}`;
  const invalid = input.feedback?.kind === "error";

  const field = Match.value(input.field).pipe(
    Match.discriminator("kind")("text", text => textFieldHtml(text, input.answer, questionId, invalid)),
    Match.discriminator("kind")("line", line => lineFieldHtml(line, input.answer, questionId, invalid)),
    Match.orElse(options => optionFieldHtml(options, input.answer, questionId, invalid)),
  );

  const actions = isStop
    ? ""
    : `<div class="actions"><button class="ok" type="submit" data-continue${submitAttributes(input.action)}>${escapeHtml(input.action.label)}</button><span class="hint" data-enhancement hidden>${escapeHtml(input.enterHint.text)} <b>${escapeHtml(input.enterHint.key)}</b></span></div>`;

  const enhancement = input.enhancement;

  const recoveryUi = enhancement && input.recovery?.enabled
    ? `<div class="recover" data-recovery-ui hidden><p>This tab kept a copy of your answers. Check them before you use them.</p><button class="link" type="button" data-recover>${escapeHtml(enhancement.recoveryLabel)}</button></div>`
    : "";

  const formHtml = `<form class="screen" id="apply-form" data-n="${input.screen}" data-question-key="${escapeHtml(input.questionKey ?? input.field.name)}"${recoveryAttributes(input.recovery)} action="${escapeHtml(actionUrl)}" method="post" aria-labelledby="${questionId}">${hiddenFieldsHtml(input.hiddenFields)}${introHtml(input.intro)}${recoveryUi}<div class="num" aria-hidden="true">${escapeHtml(input.progressLabel)}</div><h2 class="q" id="${questionId}">${escapeHtml(input.question)}</h2><p class="help" id="apply-help">${escapeHtml(input.help)}</p>${field}${feedbackHtml(input.feedback)}${expiryHtml(input.expiry)}${actions}</form>`;
  const navigationHtml = stageNavigation(input.navigation, input.action, input.screen > 1 && input.navigation.previousUrl !== undefined, !isStop && input.screen < input.total);

  return stageDocument(
    input.chrome,
    input.progressLabel,
    input.screen,
    input.total,
    formHtml,
    navigationHtml,
    "apply",
    "t-apply",
    input.intro ? "" : undefined,
  );
}

function reviewAnswersHtml(answers: readonly ApplyReviewAnswer[], editUrls: readonly ApplyLink[]): string {
  if (answers.length !== editUrls.length) {
    throw new RangeError("Review answers and edit links must have matching lengths");
  }

  return answers.map((answer, index) => {
    const edit = editUrls[index];

    if (edit === undefined) {
      throw new RangeError("Review edit link is missing");
    }

    return `<div><dt><span>${escapeHtml(answer.question)}</span><a href="${escapeHtml(safeUrl(edit.url))}">${escapeHtml(edit.label)}</a></dt><dd>${escapeHtml(answer.answer)}</dd></div>`;
  }).join("");
}

export function renderApplyReview(
  answers: readonly ApplyReviewAnswer[],
  editUrls: readonly ApplyLink[],
  confirmLabel: string,
  action: ApplyReviewAction,
): string {
  const actionUrl = safeUrl(action.url);
  const answersHtml = reviewAnswersHtml(answers, editUrls);
  const checked = action.confirmed === true ? " checked" : "";
  const ariaInvalid = action.error === undefined ? "" : ` aria-invalid="true" autofocus`;

  const errorHtml = action.error === undefined
    ? `<p class="err" id="apply-error" hidden></p>`
    : `<p class="err" id="apply-error" role="alert">${escapeHtml(action.error)}</p>`;

  const noticeHtml = action.notice === undefined
    ? `<p class="notice" id="apply-notice" hidden></p>`
    : `<p class="notice" id="apply-notice" role="status">${escapeHtml(action.notice)}</p>`;

  const lootPolicyLinksHtml = action.lootPolicyLinks
    .map(link => `<a class="policy-link" href="${escapeHtml(safeUrl(link.url))}" target="_blank" rel="noopener noreferrer">${escapeHtml(link.label)}</a>`)
    .join("");

  const confirmationHtml = `<div class="field"><label class="opt wide"><input type="checkbox" name="confirm" value="yes" required${checked} aria-describedby="apply-help apply-error"${ariaInvalid}><span class="key" aria-hidden="true">✓</span><span class="lbl">${escapeHtml(confirmLabel)}</span></label><div class="policy-agreement"><label class="opt wide"><input type="checkbox" name="loot_policy" value="yes" required aria-describedby="apply-help apply-error"${ariaInvalid}><span class="key" aria-hidden="true">✓</span><span class="lbl">${escapeHtml(action.lootPolicyAgreementLabel)}</span></label><div class="policy-links">${lootPolicyLinksHtml}</div></div><div class="policy-agreement"><p class="policy-note">${escapeHtml(action.addonExplanation)}</p><label class="opt wide"><input type="checkbox" name="addon" value="yes" required aria-describedby="apply-help apply-error"${ariaInvalid}><span class="key" aria-hidden="true">✓</span><span class="lbl">${escapeHtml(action.addonAgreementLabel)}</span></label></div><label class="opt wide"><input type="checkbox" name="consent" value="yes" required aria-describedby="apply-help apply-error"${ariaInvalid}><span class="key" aria-hidden="true">✓</span><span class="lbl">${escapeHtml(action.consentLabel)}</span></label></div>`;
  const formHtml = `<form class="screen" id="apply-form" data-n="review" data-question-key="review"${recoveryAttributes(action.recovery)} action="${escapeHtml(actionUrl)}" method="post" aria-labelledby="q-review">${hiddenFieldsHtml(action.hiddenFields)}<h2 class="q" id="q-review">${escapeHtml(action.question)}</h2><p class="help" id="apply-help">${escapeHtml(action.help)}</p><dl class="answers">${answersHtml}</dl>${confirmationHtml}${noticeHtml}${errorHtml}${expiryHtml(action.expiry)}<div class="actions"><button class="ok" type="submit"${submitAttributes(action)}>${escapeHtml(action.label)}</button></div></form>`;
  const navigationHtml = stageNavigation(action.navigation, action, action.navigation.previousUrl !== undefined, false);

  return stageDocument(
    action.chrome,
    action.progressLabel,
    1,
    1,
    formHtml,
    navigationHtml,
  );
}

function sentStepsHtml(steps: ApplySentState["steps"]): string {
  if (steps.length !== 3) {
    throw new RangeError("Application receipt must have exactly three steps");
  }

  return `<ol class="steps" role="list">${steps.map((step, index) => `<li><span class="step-n">${index + 1}</span><div><b>${escapeHtml(step.title)}</b><p>${escapeHtml(step.body)}</p></div></li>`).join("")}</ol>`;
}

function sentStateHtml(state: ApplySentState): string {
  const message = state.kind === "thread"
    ? ""
    : `<p class="${state.kind === "outcome" ? "outcome" : "dim"}">${escapeHtml(state.message)}</p>`;

  const link = state.kind === "pending" ? undefined : state.link;
  const action = link === undefined ? "" : `<a class="ok" href="${escapeHtml(safeUrl(link.url))}">${escapeHtml(link.label)}</a>`;

  const saved = state.statusLink === undefined
    ? ""
    : `<p class="help small saved">${escapeHtml(state.statusLink.text)} <a href="${escapeHtml(safeUrl(state.statusLink.url))}">${escapeHtml(state.statusLink.url)}</a></p>`;

  const closed = state.kind === "outcome";
  const steps = closed ? "" : sentStepsHtml(state.steps);
  const hint = closed ? "" : `<span class="hint">${escapeHtml(state.status)}</span>`;
  const actions = action === "" && hint === "" ? "" : `<div class="actions">${action}${hint}</div>`;

  return `<h1 class="q big" id="t-sent">${escapeHtml(state.chrome.title)}</h1><p class="help">${escapeHtml(state.body)}</p>${steps}${message}${actions}${saved}`;
}

export function renderApplySent(state: ApplySentState): string {
  return stageDocument(
    state.chrome,
    "Application complete",
    1,
    1,
    `<div class="screen sent" data-recovery-terminal>${sentStateHtml(state)}</div>`,
    "",
    "sent",
    "t-sent",
    "",
  );
}
