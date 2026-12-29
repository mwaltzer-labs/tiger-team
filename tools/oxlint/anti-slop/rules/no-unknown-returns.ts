import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

import {
  createTypeAliasEnvironment,
  resolvedTypeMatches,
  type TypeAliasEnvironment,
} from "../shared/type-alias-resolution.ts";

type FunctionWithReturnType =
  | ESTree.ArrowFunctionExpression
  | ESTree.Function
  | ESTree.TSCallSignatureDeclaration
  | ESTree.TSConstructSignatureDeclaration
  | ESTree.TSConstructorType
  | ESTree.TSFunctionType
  | ESTree.TSMethodSignature;

/** Ban function contracts that return unknown instead of a parsed domain type. */
export const noUnknownReturnsRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow functions whose explicit return contract is unknown or Promise<unknown>.",
    },
    messages: {
      unknownReturn:
        "This function exposes `unknown` to its caller. Parse the value at its boundary and return a named domain type.",
    },
  },
  createOnce(context) {
    let program: ESTree.Program | null = null;
    let environment: TypeAliasEnvironment | null = null;

    const getEnvironment = (): TypeAliasEnvironment | null => {
      if (environment === null && program !== null) {
        environment = createTypeAliasEnvironment(
          program,
          context.sourceCode.visitorKeys,
        );
      }
      return environment;
    };

    const mayResolveToUnknown = (type: ESTree.TSType): boolean =>
      type.type === "TSUnknownKeyword" ||
      type.type === "TSParenthesizedType" ||
      type.type === "TSUnionType" ||
      type.type === "TSTypeReference";

    const resolvesToUnknown = (type: ESTree.TSType): boolean => {
      if (!mayResolveToUnknown(type)) return false;
      if (type.type === "TSUnknownKeyword") return true;
      const resolved = getEnvironment();
      return (
        resolved !== null &&
        resolvedTypeMatches(type, resolved, (current, matches) => {
          if (current.type === "TSUnknownKeyword") return true;
          if (current.type === "TSParenthesizedType") {
            return matches(current.typeAnnotation);
          }
          if (current.type === "TSUnionType") return current.types.some(matches);
          if (
            current.type !== "TSTypeReference" ||
            current.typeName.type !== "Identifier" ||
            (current.typeName.name !== "Promise" &&
              current.typeName.name !== "PromiseLike")
          ) {
            return false;
          }
          const value = current.typeArguments?.params[0];
          return value !== undefined && matches(value);
        })
      );
    };

    const checkReturnType = (node: FunctionWithReturnType) => {
      const annotation = node.returnType;
      if (annotation === null || annotation === undefined) return;
      if (!resolvesToUnknown(annotation.typeAnnotation)) return;
      context.report({ node: annotation.typeAnnotation, messageId: "unknownReturn" });
    };

    return {
      before() {
        program = null;
        environment = null;
      },
      Program(node) {
        program = node;
        environment = null;
      },
      ArrowFunctionExpression: checkReturnType,
      FunctionDeclaration: checkReturnType,
      FunctionExpression: checkReturnType,
      TSCallSignatureDeclaration: checkReturnType,
      TSConstructSignatureDeclaration: checkReturnType,
      TSConstructorType: checkReturnType,
      TSDeclareFunction: checkReturnType,
      TSEmptyBodyFunctionExpression: checkReturnType,
      TSFunctionType: checkReturnType,
      TSMethodSignature: checkReturnType,
    };
  },
});
