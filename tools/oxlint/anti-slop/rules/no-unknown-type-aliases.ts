import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

import {
	createTypeAliasEnvironment,
	resolvedTypeMatches,
	type TypeAliasEnvironment,
} from "../shared/type-alias-resolution.ts";

/** Ban named aliases that merely conceal TypeScript's unknown top type. */
export const noUnknownTypeAliasesRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow type aliases whose resolved type is unknown; unknown must remain visible at an allowed boundary.",
		},
		messages: {
			unknownAlias:
				"Type alias `{{alias}}` hides `unknown`. Keep `unknown` explicit at the parsing boundary or on an allowed `cause` field; otherwise use the parsed owner type.",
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

		const resolvesToUnknown = (type: ESTree.TSType): boolean => {
			if (
				type.type !== "TSUnknownKeyword" &&
				type.type !== "TSParenthesizedType" &&
				type.type !== "TSUnionType" &&
				type.type !== "TSTypeReference"
			) {
				return false;
			}
			if (type.type === "TSUnknownKeyword") return true;
			const resolved = getEnvironment();
			return (
				resolved !== null &&
				resolvedTypeMatches(type, resolved, (current, matches) => {
					if (current.type === "TSUnknownKeyword") return true;
					if (current.type === "TSParenthesizedType") {
						return matches(current.typeAnnotation);
					}
					return current.type === "TSUnionType" && current.types.some(matches);
				})
			);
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
			TSTypeAliasDeclaration(node) {
				if (!resolvesToUnknown(node.typeAnnotation)) return;
				context.report({
					node: node.id,
					messageId: "unknownAlias",
					data: { alias: node.id.name },
				});
			},
		};
	},
});
