import ts from "typescript";

export interface SourceComment {
  readonly kind: "line" | "block";
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
}

export interface AstroScriptBlock {
  readonly code: string;
  readonly start: number;
  readonly browser: boolean;
  readonly tsx?: boolean;
}

export interface MarkupScriptBlock {
  readonly code: string;
  readonly start: number;
  readonly virtualExt: ".ts" | ".tsx";
}

const RAW_TEXT_TAGS = new Set(["script", "style", "textarea", "title"]);

const RCDATA_EXPRESSION_TAGS = new Set(["textarea", "title"]);

const NO_REGEX_AFTER = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.Identifier,
  ts.SyntaxKind.NumericLiteral,
  ts.SyntaxKind.BigIntLiteral,
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateTail,
  ts.SyntaxKind.RegularExpressionLiteral,
  ts.SyntaxKind.ThisKeyword,
  ts.SyntaxKind.SuperKeyword,
  ts.SyntaxKind.TrueKeyword,
  ts.SyntaxKind.FalseKeyword,
  ts.SyntaxKind.NullKeyword,
  ts.SyntaxKind.CloseParenToken,
  ts.SyntaxKind.CloseBracketToken,
  ts.SyntaxKind.CloseBraceToken,
  ts.SyntaxKind.PlusPlusToken,
  ts.SyntaxKind.MinusMinusToken,
  ts.SyntaxKind.LessThanToken,
]);

const JS_SCRIPT_TYPES = new Set([
  "",
  "module",
  "text/javascript",
  "application/javascript",
  "text/ecmascript",
  "application/ecmascript",
]);

const TAG_NAME = /<([a-zA-Z][\w:.-]*)/uy;

const ATTRIBUTE_NAME = /[^\s=>/{]+/uy;

const UNQUOTED_VALUE = /[^\s>]+/uy;

const CONTROL_FLOW_PAREN_KEYWORDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.IfKeyword,
  ts.SyntaxKind.WhileKeyword,
  ts.SyntaxKind.ForKeyword,
  ts.SyntaxKind.WithKeyword,
]);

const OBJECT_LITERAL_BEFORE_BRACE = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.OpenParenToken,
  ts.SyntaxKind.OpenBracketToken,
  ts.SyntaxKind.CommaToken,
  ts.SyntaxKind.QuestionToken,
  ts.SyntaxKind.DotDotDotToken,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.ReturnKeyword,
  ts.SyntaxKind.YieldKeyword,
  ts.SyntaxKind.AwaitKeyword,
  ts.SyntaxKind.ThrowKeyword,
  ts.SyntaxKind.TypeOfKeyword,
  ts.SyntaxKind.DeleteKeyword,
  ts.SyntaxKind.InKeyword,
  ts.SyntaxKind.InstanceOfKeyword,
  ts.SyntaxKind.NewKeyword,
  ts.SyntaxKind.OfKeyword,
  ts.SyntaxKind.AsKeyword,
  ts.SyntaxKind.SatisfiesKeyword,
  ts.SyntaxKind.DefaultKeyword,
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.AsteriskAsteriskToken,
  ts.SyntaxKind.SlashToken,
  ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.BarToken,
  ts.SyntaxKind.CaretToken,
  ts.SyntaxKind.TildeToken,
  ts.SyntaxKind.ExclamationToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.LessThanLessThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
]);

type BraceKind = "astro" | "block" | "expr-block" | "object" | "template";

interface PendingHeader {
  readonly kind: "block" | "expr-block";
  readonly parenDepth: number;
  readonly bracketDepth: number;
  angleDepth: number;
}

interface BraceFrame {
  readonly kind: BraceKind;
  readonly parenBase: number;
  readonly bracketBase: number;
  ternaryDepth: number;
  inReturnType: boolean;
  returnTypeParenBase: number;
  returnTypeBracketBase: number;
  readonly pendingHeaders: PendingHeader[];
}

const RETURN_TYPE_LITERAL_BEFORE_BRACE = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.ColonToken,
  ts.SyntaxKind.BarToken,
  ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.CommaToken,
]);

export function isJavaScriptScriptType(typeAttr: string | null | undefined): boolean {
  if (typeAttr === undefined || typeAttr === null) return true;

  return JS_SCRIPT_TYPES.has(typeAttr.trim().toLowerCase());
}

export function withoutComments(text: string): string {
  return text.replaceAll(
    /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\/\*[\s\S]*?\*\/|\/\/.*$/gmu,
    (token) => (token.startsWith("/") ? "" : token),
  );
}

function wrapExpressionBlock(raw: string): string {
  const inner = raw.startsWith("{") && raw.endsWith("}") ? raw.slice(1, -1) : raw;
  const stripped = withoutComments(inner).trimStart();

  return stripped.startsWith("...") ? `({${inner}})` : `(${inner})`;
}

function isStatementBodyKind(kind: BraceKind): boolean {
  return kind === "block" || kind === "expr-block";
}

function isExpressionPosition(
  stack: readonly BraceFrame[],
  parenDepth: number,
  bracketDepth: number,
  prevToken: ts.SyntaxKind,
  prevPrevToken: ts.SyntaxKind,
  prevColonWasTernary: boolean,
  forClassOrFn: boolean,
): boolean {
  const top = stack.at(-1);

  if (top === undefined) return false;

  if (!isStatementBodyKind(top.kind)) return true;

  if (parenDepth > top.parenBase || bracketDepth > top.bracketBase) return true;

  if (
    forClassOrFn
    && prevToken === ts.SyntaxKind.DefaultKeyword
    && prevPrevToken === ts.SyntaxKind.ExportKeyword
  ) {
    return false;
  }

  if (OBJECT_LITERAL_BEFORE_BRACE.has(prevToken)) return true;

  if (prevToken === ts.SyntaxKind.VoidKeyword && prevPrevToken !== ts.SyntaxKind.ColonToken) {
    return true;
  }

  if (prevToken === ts.SyntaxKind.ColonToken && prevColonWasTernary) return true;

  return false;
}

function classifyOpenBrace(
  stack: readonly BraceFrame[],
  parenDepth: number,
  bracketDepth: number,
  prevToken: ts.SyntaxKind,
  prevPrevToken: ts.SyntaxKind,
  prevColonWasTernary: boolean,
): BraceKind {
  const top = stack.at(-1);

  if (top === undefined) return "astro";

  const atReturnTypeBase =
    top.inReturnType
    && parenDepth === top.returnTypeParenBase
    && bracketDepth === top.returnTypeBracketBase;

  if (atReturnTypeBase && RETURN_TYPE_LITERAL_BEFORE_BRACE.has(prevToken)) {
    return "object";
  }

  const topHeader = top.pendingHeaders.at(-1);

  if (
    topHeader !== undefined
    && parenDepth === topHeader.parenDepth
    && bracketDepth === topHeader.bracketDepth
    && topHeader.angleDepth === 0
  ) {
    top.pendingHeaders.pop();

    if (atReturnTypeBase) top.inReturnType = false;

    return topHeader.kind;
  }

  if (atReturnTypeBase) {
    top.inReturnType = false;

    return "block";
  }

  if (OBJECT_LITERAL_BEFORE_BRACE.has(prevToken)) return "object";

  if (prevToken === ts.SyntaxKind.VoidKeyword && prevPrevToken !== ts.SyntaxKind.ColonToken) {
    return "object";
  }

  if (prevToken === ts.SyntaxKind.OpenBraceToken && !isStatementBodyKind(top.kind)) return "object";

  if (prevToken === ts.SyntaxKind.ColonToken && (!isStatementBodyKind(top.kind) || prevColonWasTernary)) {
    return "object";
  }

  return "block";
}

function scanBalancedJs(
  content: string,
  open: number,
  initialStack: readonly BraceKind[],
  initialPrevToken: ts.SyntaxKind,
  scanner: ts.Scanner,
): number {
  const stack: BraceFrame[] = initialStack.map(kind => ({
    kind,
    parenBase: 0,
    bracketBase: 0,
    ternaryDepth: 0,
    inReturnType: false,
    returnTypeParenBase: 0,
    returnTypeBracketBase: 0,
    pendingHeaders: [],
  }));

  const parenStack: boolean[] = [];
  let bracketDepth = 0;
  let prevToken = initialPrevToken;
  let prevPrevToken = ts.SyntaxKind.Unknown;
  let controlFlowParenPending = false;
  let prevWasFor = false;
  let prevClosedControlFlowParen = false;
  let prevClosedBlockBrace = false;
  let pendingQuestion = false;
  let prevColonWasTernary = false;
  let prevAsyncWasExprPos = false;

  while (true) {
    let token = scanner.scan();

    if (token === ts.SyntaxKind.EndOfFileToken) return content.length;

    const regexAllowedAfterPrev =
      prevToken === ts.SyntaxKind.CloseParenToken
        ? prevClosedControlFlowParen
        : prevToken === ts.SyntaxKind.CloseBraceToken
          ? prevClosedBlockBrace
          : !NO_REGEX_AFTER.has(prevToken);

    if (
      (token === ts.SyntaxKind.SlashToken || token === ts.SyntaxKind.SlashEqualsToken)
      && regexAllowedAfterPrev
    ) {
      token = scanner.reScanSlashToken();
    }

    const currentFrame = stack.at(-1);

    if (pendingQuestion) {
      if (
        token !== ts.SyntaxKind.ColonToken
        && token !== ts.SyntaxKind.CommaToken
        && token !== ts.SyntaxKind.CloseParenToken
        && token !== ts.SyntaxKind.SemicolonToken
        && currentFrame !== undefined
      ) {
        currentFrame.ternaryDepth += 1;
      }

      pendingQuestion = false;
    }

    let colonWasTernary = false;

    if (token === ts.SyntaxKind.QuestionToken) {
      pendingQuestion = true;
    } else if (token === ts.SyntaxKind.ColonToken && currentFrame !== undefined && currentFrame.ternaryDepth > 0) {
      currentFrame.ternaryDepth -= 1;
      colonWasTernary = true;
    }

    const isPropertyAccess =
      prevToken === ts.SyntaxKind.DotToken || prevToken === ts.SyntaxKind.QuestionDotToken;

    let asyncWasExprPos = false;

    if (!isPropertyAccess && token === ts.SyntaxKind.AsyncKeyword) {
      asyncWasExprPos = isExpressionPosition(
        stack,
        parenStack.length,
        bracketDepth,
        prevToken,
        prevPrevToken,
        prevColonWasTernary,
        true,
      );
    } else if (
      !isPropertyAccess
      && (token === ts.SyntaxKind.ClassKeyword || token === ts.SyntaxKind.FunctionKeyword)
      && currentFrame !== undefined
    ) {
      const isExpr =
        token === ts.SyntaxKind.FunctionKeyword && prevToken === ts.SyntaxKind.AsyncKeyword
          ? prevAsyncWasExprPos
          : isExpressionPosition(
              stack,
              parenStack.length,
              bracketDepth,
              prevToken,
              prevPrevToken,
              prevColonWasTernary,
              true,
            );

      currentFrame.pendingHeaders.push({
        kind: isExpr ? "expr-block" : "block",
        parenDepth: parenStack.length,
        bracketDepth,
        angleDepth: 0,
      });
    }

    if (
      token === ts.SyntaxKind.ColonToken
      && !colonWasTernary
      && prevToken === ts.SyntaxKind.CloseParenToken
      && currentFrame !== undefined
    ) {
      currentFrame.inReturnType = true;
      currentFrame.returnTypeParenBase = parenStack.length;
      currentFrame.returnTypeBracketBase = bracketDepth;
    }

    const activeHeader = currentFrame?.pendingHeaders.at(-1);

    if (
      activeHeader !== undefined
      && parenStack.length === activeHeader.parenDepth
      && bracketDepth === activeHeader.bracketDepth
    ) {
      if (token === ts.SyntaxKind.LessThanToken) {
        activeHeader.angleDepth += 1;
      } else if (token === ts.SyntaxKind.GreaterThanToken && activeHeader.angleDepth > 0) {
        activeHeader.angleDepth -= 1;
      } else if (token === ts.SyntaxKind.GreaterThanGreaterThanToken && activeHeader.angleDepth > 0) {
        activeHeader.angleDepth = Math.max(0, activeHeader.angleDepth - 2);
      } else if (token === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken && activeHeader.angleDepth > 0) {
        activeHeader.angleDepth = Math.max(0, activeHeader.angleDepth - 3);
      } else if (token === ts.SyntaxKind.SemicolonToken) {
        currentFrame?.pendingHeaders.pop();
      }
    }

    if (
      currentFrame !== undefined
      && currentFrame.inReturnType
      && (token === ts.SyntaxKind.SemicolonToken || token === ts.SyntaxKind.EqualsToken)
      && parenStack.length === currentFrame.returnTypeParenBase
      && bracketDepth === currentFrame.returnTypeBracketBase
    ) {
      currentFrame.inReturnType = false;
    }

    let closedControlFlowParen = false;

    if (token === ts.SyntaxKind.OpenParenToken) {
      parenStack.push(controlFlowParenPending);
      controlFlowParenPending = false;
      prevWasFor = false;
    } else if (token === ts.SyntaxKind.CloseParenToken) {
      closedControlFlowParen = parenStack.pop() ?? false;
      controlFlowParenPending = false;
      prevWasFor = false;

      if (currentFrame !== undefined && currentFrame.inReturnType && parenStack.length < currentFrame.returnTypeParenBase) {
        currentFrame.inReturnType = false;
      }
    } else if (!isPropertyAccess && CONTROL_FLOW_PAREN_KEYWORDS.has(token)) {
      controlFlowParenPending = true;
      prevWasFor = token === ts.SyntaxKind.ForKeyword;
    } else if (prevWasFor && token === ts.SyntaxKind.AwaitKeyword) {
      controlFlowParenPending = true;
      prevWasFor = false;
    } else {
      controlFlowParenPending = false;
      prevWasFor = false;
    }

    if (token === ts.SyntaxKind.OpenBracketToken) {
      bracketDepth += 1;
    } else if (token === ts.SyntaxKind.CloseBracketToken) {
      bracketDepth = Math.max(0, bracketDepth - 1);

      if (currentFrame !== undefined && currentFrame.inReturnType && bracketDepth < currentFrame.returnTypeBracketBase) {
        currentFrame.inReturnType = false;
      }
    }

    let closedBlockBrace = false;

    if (token === ts.SyntaxKind.OpenBraceToken) {
      stack.push({
        kind: classifyOpenBrace(
          stack,
          parenStack.length,
          bracketDepth,
          prevToken,
          prevPrevToken,
          prevColonWasTernary,
        ),
        parenBase: parenStack.length,
        bracketBase: bracketDepth,
        ternaryDepth: 0,
        inReturnType: false,
        returnTypeParenBase: parenStack.length,
        returnTypeBracketBase: bracketDepth,
        pendingHeaders: [],
      });
    } else if (token === ts.SyntaxKind.TemplateHead) {
      stack.push({
        kind: "template",
        parenBase: parenStack.length,
        bracketBase: bracketDepth,
        ternaryDepth: 0,
        inReturnType: false,
        returnTypeParenBase: parenStack.length,
        returnTypeBracketBase: bracketDepth,
        pendingHeaders: [],
      });
    } else if (token === ts.SyntaxKind.CloseBraceToken) {
      if (stack.at(-1)?.kind === "template") {
        token = scanner.reScanTemplateToken(false);

        if (token === ts.SyntaxKind.TemplateTail) {
          stack.pop();

          if (stack.length === 0) return open + scanner.getTextPos();
        }
      } else {
        const popped = stack.pop();
        closedBlockBrace = popped?.kind === "block";

        if (stack.length === 0) return open + scanner.getTextPos();
      }
    }

    prevPrevToken = prevToken;
    prevToken = token;
    prevClosedControlFlowParen = closedControlFlowParen;
    prevClosedBlockBrace = closedBlockBrace;
    prevColonWasTernary = colonWasTernary;
    prevAsyncWasExprPos = asyncWasExprPos;
  }
}

function skipBraces(content: string, open: number): number {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    content.slice(open),
  );

  return scanBalancedJs(content, open, [], ts.SyntaxKind.Unknown, scanner);
}

interface ScannedTemplateLiteral {
  readonly end: number;
  readonly staticValue: string | null;
}

function skipTemplateLiteral(content: string, open: number): ScannedTemplateLiteral {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    content.slice(open),
  );

  const first = scanner.scan();

  if (first === ts.SyntaxKind.NoSubstitutionTemplateLiteral) {
    return { end: open + scanner.getTextPos(), staticValue: scanner.getTokenValue() };
  }

  if (first !== ts.SyntaxKind.TemplateHead) {
    return { end: content.length, staticValue: null };
  }

  return {
    end: scanBalancedJs(content, open, ["template"], first, scanner),
    staticValue: null,
  };
}

function extractRcdataExpressions(
  content: string,
  from: number,
  lowerTag: string,
  onExpression: (code: string, start: number) => void,
): number {
  const closePattern = new RegExp(`</${lowerTag}\\b[^>]*>`, "iu");
  let cursor = from;

  while (cursor < content.length) {
    const closeMatch = closePattern.exec(content.slice(cursor));
    const closeAt = closeMatch === null ? content.length : cursor + closeMatch.index;
    const nextBrace = content.indexOf("{", cursor);

    if (nextBrace !== -1 && nextBrace < closeAt) {
      const end = skipBraces(content, nextBrace);
      onExpression(wrapExpressionBlock(content.slice(nextBrace, end)), nextBrace);
      cursor = end;
      continue;
    }

    return closeMatch === null ? content.length : closeAt + closeMatch[0].length;
  }

  return content.length;
}

function skipSpace(content: string, index: number): number {
  let next = index;

  while (/\s/u.test(content[next] ?? "")) next += 1;

  return next;
}

function readAstroTag(content: string, from: number, blocks: AstroScriptBlock[]) {
  const attributes = new Map<string, string | null>();
  let index = from;

  while (index < content.length) {
    if (content[index] === ">") return { attributes, end: index + 1, selfClosing: false };

    if (content.startsWith("/>", index)) return { attributes, end: index + 2, selfClosing: true };

    if (content[index] === "{") {
      const end = skipBraces(content, index);
      blocks.push({ code: wrapExpressionBlock(content.slice(index, end)), start: index, browser: false, tsx: true });
      attributes.set("{...}", null);
      index = end;
      continue;
    }

    ATTRIBUTE_NAME.lastIndex = index;
    const name = ATTRIBUTE_NAME.exec(content)?.[0];

    if (name === undefined) {
      index += 1;
      continue;
    }

    index = skipSpace(content, ATTRIBUTE_NAME.lastIndex);

    if (content[index] !== "=") {
      attributes.set(name, null);
      continue;
    }

    index = skipSpace(content, index + 1);
    const quote = content[index] ?? "";

    if (quote === "\"" || quote === "'") {
      const close = content.indexOf(quote, index + 1);
      const end = close === -1 ? content.length : close;
      attributes.set(name, content.slice(index + 1, end));
      index = end + 1;
    } else if (quote === "`") {
      const template = skipTemplateLiteral(content, index);
      blocks.push({ code: `(${content.slice(index, template.end)})`, start: index, browser: false, tsx: true });
      attributes.set(name, template.staticValue);
      index = template.end;
    } else if (quote === "{") {
      const end = skipBraces(content, index);
      blocks.push({ code: wrapExpressionBlock(content.slice(index, end)), start: index, browser: false, tsx: true });
      attributes.set(name, null);
      index = end;
    } else {
      UNQUOTED_VALUE.lastIndex = index;
      attributes.set(name, UNQUOTED_VALUE.exec(content)?.[0] ?? null);
      index = Math.max(UNQUOTED_VALUE.lastIndex, index + 1);
    }
  }

  return { attributes, end: content.length, selfClosing: false };
}

export function extractAstroScriptBlocks(content: string): AstroScriptBlock[] {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content);
  const blocks: AstroScriptBlock[] = frontmatter === null ? [] : [{ code: frontmatter[1] ?? "", start: content.indexOf("\n") + 1, browser: false }];
  let index = frontmatter === null ? 0 : frontmatter[0].length;

  while (index < content.length) {
    const nextTag = content.indexOf("<", index);
    const nextBrace = content.indexOf("{", index);

    if (nextTag === -1 && nextBrace === -1) break;

    if (nextBrace !== -1 && (nextTag === -1 || nextBrace < nextTag)) {
      const end = skipBraces(content, nextBrace);
      blocks.push({ code: wrapExpressionBlock(content.slice(nextBrace, end)), start: nextBrace, browser: false, tsx: true });
      index = end;
      continue;
    }

    const open = nextTag;

    if (content.startsWith("<!--", open)) {
      const close = content.indexOf("-->", open + 4);
      index = close === -1 ? content.length : close + 3;
      continue;
    }

    TAG_NAME.lastIndex = open;
    const name = TAG_NAME.exec(content)?.[1];

    if (name === undefined) {
      index = open + 1;
      continue;
    }

    const tag = readAstroTag(content, TAG_NAME.lastIndex, blocks);
    const lowerName = name.toLowerCase();
    const isJsScript = lowerName === "script" && isJavaScriptScriptType(tag.attributes.get("type"));
    const src = tag.attributes.get("src");
    index = tag.end;

    if (isJsScript && src !== undefined && src !== null) blocks.push({ code: `import ${JSON.stringify(src)};`, start: open, browser: true });

    if (tag.selfClosing || (!RAW_TEXT_TAGS.has(lowerName) && !tag.attributes.has("is:raw"))) continue;

    if (RCDATA_EXPRESSION_TAGS.has(lowerName) && !tag.attributes.has("is:raw")) {
      index = extractRcdataExpressions(content, index, lowerName, (code, start) => {
        blocks.push({ code, start, browser: false, tsx: true });
      });
      continue;
    }

    const closePattern = new RegExp(`</${lowerName}\\b[^>]*>`, "iu");
    const closeMatch = closePattern.exec(content.slice(index));
    const bodyEnd = closeMatch === null ? content.length : index + closeMatch.index;
    const body = content.slice(index, bodyEnd);

    if (isJsScript && body.trim().length > 0) blocks.push({ code: body, start: index, browser: true });

    index = closeMatch === null ? content.length : bodyEnd + closeMatch[0].length;
  }

  return blocks;
}

interface MarkupTagEnd {
  readonly end: number;
  readonly selfClosing: boolean;
}

function readMarkupTagEnd(
  content: string,
  from: number,
  blocks: MarkupScriptBlock[],
): MarkupTagEnd {
  let index = from;

  while (index < content.length) {
    const ch = content[index];

    if (ch === ">") {
      return { end: index + 1, selfClosing: false };
    }

    if (content.startsWith("/>", index)) {
      return { end: index + 2, selfClosing: true };
    }

    if (ch === "{") {
      const end = skipBraces(content, index);
      blocks.push({
        code: wrapExpressionBlock(content.slice(index, end)),
        start: index,
        virtualExt: ".tsx",
      });
      index = end;
      continue;
    }

    if (ch === "`") {
      const template = skipTemplateLiteral(content, index);
      blocks.push({
        code: `(${content.slice(index, template.end)})`,
        start: index,
        virtualExt: ".tsx",
      });
      index = template.end;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const close = content.indexOf(ch, index + 1);
      index = close === -1 ? content.length : close + 1;
      continue;
    }

    index += 1;
  }

  return { end: content.length, selfClosing: false };
}

export function extractMarkupScriptBlocks(
  file: string,
  content: string,
): readonly MarkupScriptBlock[] {
  const blocks: MarkupScriptBlock[] = [];
  const isAstro = file.endsWith(".astro");

  const frontmatter = isAstro
    ? /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content)
    : null;

  if (frontmatter !== null) {
    blocks.push({
      code: frontmatter[1] ?? "",
      start: content.indexOf("\n") + 1,
      virtualExt: ".ts",
    });
  }

  let index = frontmatter === null ? 0 : frontmatter[0].length;
  let sawMarkupTag = frontmatter !== null;

  while (index < content.length) {
    const nextTag = content.indexOf("<", index);
    const nextBrace = content.indexOf("{", index);

    if (nextTag === -1 && nextBrace === -1) {
      break;
    }

    if (nextBrace !== -1 && (nextTag === -1 || nextBrace < nextTag)) {
      const end = skipBraces(content, nextBrace);
      blocks.push({
        code: wrapExpressionBlock(content.slice(nextBrace, end)),
        start: nextBrace,
        virtualExt: ".tsx",
      });
      index = end;
      continue;
    }

    const open = nextTag;

    if (content.startsWith("<!--", open)) {
      sawMarkupTag = true;
      const close = content.indexOf("-->", open + 4);
      index = close === -1 ? content.length : close + 3;
      continue;
    }

    TAG_NAME.lastIndex = open;
    const tagName = TAG_NAME.exec(content)?.[1];

    if (tagName === undefined) {
      index = open + 1;
      continue;
    }

    sawMarkupTag = true;
    const tag = readMarkupTagEnd(content, TAG_NAME.lastIndex, blocks);
    index = tag.end;
    const lowerTag = tagName.toLowerCase();

    if (tag.selfClosing || !RAW_TEXT_TAGS.has(lowerTag)) {
      continue;
    }

    if (RCDATA_EXPRESSION_TAGS.has(lowerTag)) {
      index = extractRcdataExpressions(content, index, lowerTag, (code, start) => {
        blocks.push({ code, start, virtualExt: ".tsx" });
      });
      continue;
    }

    const closePattern = new RegExp(`</${lowerTag}\\b[^>]*>`, "iu");
    const closeMatch = closePattern.exec(content.slice(index));

    const bodyEnd =
      closeMatch === null ? content.length : index + closeMatch.index;

    if (lowerTag === "script") {
      blocks.push({
        code: content.slice(index, bodyEnd),
        start: index,
        virtualExt: ".ts",
      });
    }

    index = closeMatch === null ? content.length : bodyEnd + closeMatch[0].length;
  }

  if (!sawMarkupTag && blocks.length === 0) {
    return [{ code: content, start: 0, virtualExt: ".ts" }];
  }

  return blocks;
}

function scriptKindFor(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;

  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;

  if (/\.[cm]?js$/u.test(file)) return ts.ScriptKind.JS;

  return ts.ScriptKind.TS;
}

function readJsxScriptType(attributes: ts.JsxAttributes): string | undefined {
  for (const prop of attributes.properties) {
    if (!ts.isJsxAttribute(prop) || !ts.isIdentifier(prop.name) || prop.name.text.toLowerCase() !== "type") {
      continue;
    }

    if (prop.initializer !== undefined && ts.isStringLiteral(prop.initializer)) {
      return prop.initializer.text;
    }
  }

  return undefined;
}

export function scanSourceFileComments(
  tree: ts.SourceFile,
  source: string,
  lineOffset = 0,
  onJsxScriptElement?: (node: ts.JsxElement) => readonly SourceComment[] | undefined,
): readonly SourceComment[] {
  if (!source.includes("//") && !source.includes("/*")) return [];

  const skipStarts: number[] = [];
  const skipEnds: number[] = [];
  const comments: Array<SourceComment & { readonly pos: number }> = [];

  const walk = (node: ts.Node): void => {
    if (
      ts.isStringLiteral(node)
      || ts.isTemplateLiteralToken(node)
      || ts.isRegularExpressionLiteral(node)
      || ts.isJsxText(node)
    ) {
      skipStarts.push(node.getStart(tree));
      skipEnds.push(node.end);

      return;
    }

    if (
      ts.isJsxElement(node)
      && ts.isIdentifier(node.openingElement.tagName)
      && node.openingElement.tagName.text.toLowerCase() === "script"
      && onJsxScriptElement !== undefined
    ) {
      const handled = onJsxScriptElement(node);

      if (handled !== undefined) {
        walk(node.openingElement);
        const bodyStart = node.openingElement.end;
        const bodyEnd = node.closingElement.getStart(tree);
        skipStarts.push(bodyStart);
        skipEnds.push(bodyEnd);

        for (const nested of handled) {
          comments.push({ ...nested, pos: bodyStart });
        }

        walk(node.closingElement);

        return;
      }
    }

    ts.forEachChild(node, walk);
  };

  walk(tree);

  let skipIndex = 0;
  let pos = ts.getShebang(source)?.length ?? 0;

  while (pos < source.length) {
    const skipStart = skipStarts[skipIndex];

    if (skipStart !== undefined && pos >= skipStart) {
      const skipEnd = skipEnds[skipIndex] ?? pos;
      skipIndex += 1;

      if (skipEnd > pos) {
        pos = skipEnd;
      }

      continue;
    }

    const ch = source.charCodeAt(pos);

    if (ch === 47) {
      const next = source.charCodeAt(pos + 1);

      if (next === 47) {
        const start = pos;
        pos += 2;

        while (pos < source.length) {
          const lineChar = source.charCodeAt(pos);

          if (lineChar === 10 || lineChar === 13 || lineChar === 0x2028 || lineChar === 0x2029) {
            break;
          }

          pos += 1;
        }

        const startLine = tree.getLineAndCharacterOfPosition(start).line + 1 + lineOffset;

        comments.push({
          pos: start,
          kind: "line",
          text: source.slice(start, pos),
          startLine,
          endLine: startLine,
        });

        continue;
      }

      if (next === 42) {
        const start = pos;
        const closeIndex = source.indexOf("*/", pos + 2);
        const end = closeIndex === -1 ? source.length : closeIndex + 2;
        const startLine = tree.getLineAndCharacterOfPosition(start).line + 1 + lineOffset;
        const endLine = tree.getLineAndCharacterOfPosition(Math.max(start, end - 1)).line + 1 + lineOffset;

        comments.push({
          pos: start,
          kind: "block",
          text: source.slice(start, end),
          startLine,
          endLine,
        });

        pos = end;

        continue;
      }
    }

    pos += 1;
  }

  comments.sort((left, right) => left.pos - right.pos);

  return comments.map(({ kind, text, startLine, endLine }) => ({ kind, text, startLine, endLine }));
}

export function scanTsComments(
  file: string,
  source: string,
  lineOffset = 0,
): readonly SourceComment[] {
  const tree = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(file),
  );

  return scanSourceFileComments(tree, source, lineOffset, (node) => {
    if (!isJavaScriptScriptType(readJsxScriptType(node.openingElement.attributes))) {
      return undefined;
    }

    const bodyStart = node.openingElement.end;
    const bodyEnd = node.closingElement.getStart(tree);
    const body = source.slice(bodyStart, bodyEnd);

    if (body.trim().length === 0) return [];

    const bodyLineOffset = tree.getLineAndCharacterOfPosition(bodyStart).line + lineOffset;

    return scanTsComments(`${file}.ts`, body, bodyLineOffset);
  });
}

export function scanMarkupComments(
  file: string,
  source: string,
): readonly SourceComment[] {
  const comments: SourceComment[] = [];

  for (const block of extractMarkupScriptBlocks(file, source)) {
    const lineOffset = source.slice(0, block.start).split("\n").length - 1;
    comments.push(...scanTsComments(`${file}${block.virtualExt}`, block.code, lineOffset));
  }

  return comments;
}
