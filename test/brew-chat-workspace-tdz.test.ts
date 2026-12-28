import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";

/** Collect every top-level lexical binding name declared by a statement. */
function declaredNames(stmt: ts.Statement): string[] {
  const names: string[] = [];
  if (ts.isVariableStatement(stmt)) {
    const flags = stmt.declarationList.flags;
    if ((flags & ts.NodeFlags.Const) || (flags & ts.NodeFlags.Let)) {
      const visitPattern = (name: ts.BindingName) => {
        if (ts.isIdentifier(name)) names.push(name.text);
        else name.elements.forEach((el) => {
          if (ts.isBindingElement(el)) visitPattern(el.name);
        });
      };
      stmt.declarationList.declarations.forEach((d) => visitPattern(d.name));
    }
  } else if (ts.isClassDeclaration(stmt) && stmt.name) {
    names.push(stmt.name.text);
  }
  return names;
}

/** True when an identifier node is a free value reference (not a property key, type, or declaration). */
function isValueReference(node: ts.Identifier): boolean {
  const p = node.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.name === node) return false;
  if (ts.isPropertyAssignment(p) && p.name === node) return false;
  if (ts.isPropertySignature(p) && p.name === node) return false;
  if (ts.isMethodDeclaration(p) && p.name === node) return false;
  if (ts.isMethodSignature(p) && p.name === node) return false;
  if (ts.isParameter(p) && p.name === node) return false;
  if (ts.isVariableDeclaration(p) && p.name === node) return false;
  if (ts.isBindingElement(p) && (p.name === node || p.propertyName === node)) return false;
  if (ts.isFunctionDeclaration(p) && p.name === node) return false;
  if (ts.isFunctionExpression(p) && p.name === node) return false;
  if (ts.isClassDeclaration(p) && p.name === node) return false;
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return false;
  if (ts.isJsxAttribute(p) && p.name === node) return false;
  if (ts.isJsxOpeningElement(p) && p.tagName === node) return false;
  if (ts.isJsxClosingElement(p) && p.tagName === node) return false;
  if (ts.isJsxSelfClosingElement(p) && p.tagName === node) return false;
  if (ts.isTypeReferenceNode(p) || ts.isTypeAliasDeclaration(p) || ts.isInterfaceDeclaration(p) || ts.isTypeParameterDeclaration(p)) return false;
  if (ts.isLabeledStatement(p) && p.label === node) return false;
  return true;
}

describe("BrewChatWorkspace early-return TDZ safety", () => {
  it("never references post-hydration lexical declarations before or inside the !hydrated early return", () => {
    const filePath = resolve(process.cwd(), "components/brew-chat-workspace.tsx");
    const source = readFileSync(filePath, "utf8");
    const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

    const component = sf.statements.find(
      (s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === "BrewChatWorkspace",
    );
    assert.ok(component?.body, "BrewChatWorkspace function declaration not found");

    const stmts = component.body.statements;
    const earlyReturnIdx = stmts.findIndex(
      (s) => ts.isIfStatement(s) && s.expression.getText(sf).trim() === "!hydrated",
    );
    assert.ok(earlyReturnIdx > 0, "if (!hydrated) early return not found in BrewChatWorkspace");

    const postEarlyDecls = new Map<string, number>();
    for (let i = earlyReturnIdx + 1; i < stmts.length; i++) {
      for (const name of declaredNames(stmts[i])) {
        const line = sf.getLineAndCharacterOfPosition(stmts[i].getStart(sf)).line + 1;
        postEarlyDecls.set(name, line);
      }
    }
    assert.ok(postEarlyDecls.size > 0, "Expected lexical declarations after !hydrated early return");

    const violations: string[] = [];
    const visit = (node: ts.Node, shadowed: Set<string>) => {
      let nextShadowed = shadowed;
      // Track block/function-scoped bindings that shadow an outer name.
      if (ts.isFunctionLike(node)) {
        nextShadowed = new Set(shadowed);
        node.parameters.forEach((param) => {
          const addParam = (n: ts.BindingName) => {
            if (ts.isIdentifier(n)) nextShadowed.add(n.text);
            else n.elements.forEach((el) => { if (ts.isBindingElement(el)) addParam(el.name); });
          };
          addParam(param.name);
        });
      } else if (ts.isBlock(node)) {
        const locals = node.statements.flatMap(declaredNames);
        if (locals.length > 0) {
          nextShadowed = new Set(shadowed);
          locals.forEach((n) => nextShadowed.add(n));
        }
      } else if (ts.isCatchClause(node) && node.variableDeclaration && ts.isIdentifier(node.variableDeclaration.name)) {
        nextShadowed = new Set(shadowed);
        nextShadowed.add(node.variableDeclaration.name.text);
      }

      if (ts.isIdentifier(node) && postEarlyDecls.has(node.text) && !nextShadowed.has(node.text) && isValueReference(node)) {
        const refLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        violations.push(`\`${node.text}\` (declared L${postEarlyDecls.get(node.text)}) referenced at L${refLine} before !hydrated early return`);
      }

      ts.forEachChild(node, (child) => visit(child, nextShadowed));
    };

    const empty = new Set<string>();
    for (let i = 0; i <= earlyReturnIdx; i++) {
      visit(stmts[i], empty);
    }

    assert.deepEqual(violations, [], `TDZ violations found:\n${violations.join("\n")}`);
  });
});
