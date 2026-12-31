import type { Expression, Node, Statement } from "@babel/types";

/**
 * Babel AST visitor keys + expression/statement type sets.
 *
 * Runtime check paths must not load @babel/types (~20ms cold import of a
 * 330KB package). This table mirrors the installed @babel/types
 * VISITOR_KEYS and FLIPPED_ALIAS_KEYS.Expression/Statement; pinned by
 * ast-keys.test.ts against Babel.
 */
const VISITOR_KEY_DATA = `
AnyTypeAnnotation|
ArgumentPlaceholder|
ArrayExpression|elements
ArrayPattern|elements,typeAnnotation
ArrayTypeAnnotation|elementType
ArrowFunctionExpression|typeParameters,params,predicate,returnType,body
AssignmentExpression|left,right
AssignmentPattern|left,right,decorators
AwaitExpression|argument
BigIntLiteral|
BigIntLiteralTypeAnnotation|
BinaryExpression|left,right
BindExpression|object,callee
BlockStatement|directives,body
BooleanLiteral|
BooleanLiteralTypeAnnotation|
BooleanTypeAnnotation|
BreakStatement|label
CallExpression|callee,typeArguments,arguments
CatchClause|param,body
ClassAccessorProperty|decorators,key,typeAnnotation,value
ClassBody|body
ClassDeclaration|decorators,id,typeParameters,superClass,superTypeArguments,mixins,implements,body
ClassExpression|decorators,id,typeParameters,superClass,superTypeArguments,mixins,implements,body
ClassImplements|id,typeParameters
ClassMethod|decorators,key,typeParameters,params,returnType,body
ClassPrivateMethod|decorators,key,typeParameters,params,returnType,body
ClassPrivateProperty|decorators,variance,key,typeAnnotation,value
ClassProperty|decorators,variance,key,typeAnnotation,value
ConditionalExpression|test,consequent,alternate
ContinueStatement|label
DebuggerStatement|
DeclareClass|id,typeParameters,extends,mixins,implements,body
DeclareExportAllDeclaration|source,attributes
DeclareExportDeclaration|declaration,specifiers,source,attributes
DeclareFunction|id,predicate
DeclareInterface|id,typeParameters,extends,body
DeclareModule|id,body
DeclareModuleExports|typeAnnotation
DeclareOpaqueType|id,typeParameters,supertype
DeclareTypeAlias|id,typeParameters,right
DeclareVariable|id
DeclaredPredicate|value
Decorator|expression
Directive|value
DirectiveLiteral|
DoExpression|body
DoWhileStatement|body,test
EmptyStatement|
EmptyTypeAnnotation|
EnumBooleanBody|members
EnumBooleanMember|id,init
EnumDeclaration|id,body
EnumDefaultedMember|id
EnumNumberBody|members
EnumNumberMember|id,init
EnumStringBody|members
EnumStringMember|id,init
EnumSymbolBody|members
ExistsTypeAnnotation|
ExportAllDeclaration|source,attributes
ExportDefaultDeclaration|declaration
ExportDefaultSpecifier|exported
ExportNamedDeclaration|declaration,specifiers,source,attributes
ExportNamespaceSpecifier|exportsFilter,exported
ExportSpecifier|local,exported
ExpressionStatement|expression
File|program
ForInStatement|left,right,body
ForOfStatement|left,right,body
ForStatement|init,test,update,body
FunctionDeclaration|id,typeParameters,params,predicate,returnType,body
FunctionExpression|id,typeParameters,params,predicate,returnType,body
FunctionTypeAnnotation|typeParameters,this,params,rest,returnType
FunctionTypeParam|name,typeAnnotation
GenericTypeAnnotation|id,typeParameters
Identifier|typeAnnotation,decorators
IfStatement|test,consequent,alternate
Import|
ImportAttribute|key,value
ImportDeclaration|specifiers,source,attributes
ImportDefaultSpecifier|local
ImportExpression|source,options
ImportNamespaceSpecifier|exportsFilter,local
ImportSpecifier|imported,local
IndexedAccessType|objectType,indexType
InferredPredicate|
InterfaceDeclaration|id,typeParameters,extends,body
InterfaceExtends|id,typeParameters
InterfaceTypeAnnotation|extends,body
InterpreterDirective|
IntersectionTypeAnnotation|types
JSXAttribute|name,value
JSXClosingElement|name
JSXClosingFragment|
JSXElement|openingElement,children,closingElement
JSXEmptyExpression|
JSXExpressionContainer|expression
JSXFragment|openingFragment,children,closingFragment
JSXIdentifier|
JSXMemberExpression|object,property
JSXNamespacedName|namespace,name
JSXOpeningElement|name,typeArguments,attributes
JSXOpeningFragment|
JSXSpreadAttribute|argument
JSXSpreadChild|expression
JSXText|
LabeledStatement|label,body
LogicalExpression|left,right
MemberExpression|object,property
MetaProperty|meta,property
MixedTypeAnnotation|
ModuleExpression|body
NewExpression|callee,typeArguments,arguments
NullLiteral|
NullLiteralTypeAnnotation|
NullableTypeAnnotation|typeAnnotation
NumberLiteralTypeAnnotation|
NumberTypeAnnotation|
NumericLiteral|
ObjectExpression|properties
ObjectMethod|decorators,key,typeParameters,params,returnType,body
ObjectPattern|decorators,properties,typeAnnotation
ObjectProperty|decorators,key,value
ObjectTypeAnnotation|properties,indexers,callProperties,internalSlots
ObjectTypeCallProperty|value
ObjectTypeIndexer|variance,id,key,value
ObjectTypeInternalSlot|id,value
ObjectTypeProperty|key,value,variance
ObjectTypeSpreadProperty|argument
OpaqueType|id,typeParameters,supertype,impltype
OptionalCallExpression|callee,typeArguments,arguments
OptionalIndexedAccessType|objectType,indexType
OptionalMemberExpression|object,property
ParenthesizedExpression|expression
Placeholder|
PrivateName|id
Program|directives,body
QualifiedTypeIdentifier|qualification,id
RegExpLiteral|
RestElement|argument,typeAnnotation
ReturnStatement|argument
SequenceExpression|expressions
SpreadElement|argument
StaticBlock|body
StringLiteral|
StringLiteralTypeAnnotation|
StringTypeAnnotation|
StructBody|body
StructDeclaration|id,superClass,body
Super|
SwitchCase|test,consequent
SwitchStatement|discriminant,cases
SymbolTypeAnnotation|
TSAnyKeyword|
TSArrayType|elementType
TSAsExpression|expression,typeAnnotation
TSBigIntKeyword|
TSBooleanKeyword|
TSCallSignatureDeclaration|typeParameters,params,returnType
TSClassImplements|expression,typeArguments
TSConditionalType|checkType,extendsType,trueType,falseType
TSConstructSignatureDeclaration|typeParameters,params,returnType
TSConstructorType|typeParameters,params,returnType
TSDeclareFunction|id,typeParameters,params,returnType
TSDeclareMethod|key,typeParameters,params,returnType
TSEnumBody|members
TSEnumDeclaration|id,body
TSEnumMember|id,initializer
TSExportAssignment|expression
TSExternalModuleReference|expression
TSFunctionType|typeParameters,params,returnType
TSImportEqualsDeclaration|id,moduleReference
TSImportType|source,options,qualifier,typeArguments
TSIndexSignature|parameters,typeAnnotation
TSIndexedAccessType|objectType,indexType
TSInferType|typeParameter
TSInstantiationExpression|expression,typeArguments
TSInterfaceBody|body
TSInterfaceDeclaration|id,typeParameters,extends,body
TSInterfaceHeritage|expression,typeArguments
TSIntersectionType|types
TSIntrinsicKeyword|
TSLiteralType|literal
TSMappedType|key,constraint,nameType,typeAnnotation
TSMethodSignature|key,typeParameters,params,returnType
TSModuleBlock|body
TSModuleDeclaration|id,body
TSNamedTupleMember|label,elementType
TSNamespaceExportDeclaration|id
TSNeverKeyword|
TSNonNullExpression|expression
TSNullKeyword|
TSNumberKeyword|
TSObjectKeyword|
TSOptionalType|typeAnnotation
TSParameterProperty|decorators,parameter
TSParenthesizedType|typeAnnotation
TSPropertySignature|key,typeAnnotation
TSQualifiedName|left,right
TSRestType|typeAnnotation
TSSatisfiesExpression|expression,typeAnnotation
TSStringKeyword|
TSSymbolKeyword|
TSTemplateLiteralType|quasis,types
TSThisType|
TSTupleType|elementTypes
TSTypeAliasDeclaration|id,typeParameters,typeAnnotation
TSTypeAnnotation|typeAnnotation
TSTypeAssertion|typeAnnotation,expression
TSTypeLiteral|members
TSTypeOperator|typeAnnotation
TSTypeParameter|name,constraint,default
TSTypeParameterDeclaration|params
TSTypeParameterInstantiation|params
TSTypePredicate|parameterName,typeAnnotation
TSTypeQuery|exprName,typeArguments
TSTypeReference|typeName,typeArguments
TSUndefinedKeyword|
TSUnionType|types
TSUnknownKeyword|
TSVoidKeyword|
TaggedTemplateExpression|tag,typeArguments,quasi
TemplateElement|
TemplateLiteral|quasis,expressions
ThisExpression|
ThisTypeAnnotation|
ThrowStatement|argument
TopicReference|
TryStatement|block,handler,finalizer
TupleTypeAnnotation|types
TypeAlias|id,typeParameters,right
TypeAnnotation|typeAnnotation
TypeCastExpression|expression,typeAnnotation
TypeParameter|bound,default,variance
TypeParameterDeclaration|params
TypeParameterInstantiation|params
TypeofTypeAnnotation|argument
UnaryExpression|argument
UnionTypeAnnotation|types
UpdateExpression|argument
V8IntrinsicIdentifier|
VariableDeclaration|declarations
VariableDeclarator|id,init
Variance|
VoidPattern|
VoidTypeAnnotation|
WhileStatement|test,body
WithStatement|object,body
YieldExpression|argument
`;

export const VISITOR_KEYS: Readonly<Record<string, readonly string[] | undefined>> = (() => {
  const table: Record<string, readonly string[]> = Object.create(null);
  for (const raw of VISITOR_KEY_DATA.split("\n")) {
    const part = raw.trim();
    if (part.length === 0) continue;
    const sep = part.indexOf("|");
    const name = sep < 0 ? part : part.slice(0, sep);
    table[name] = sep < 0 || sep === part.length - 1 ? [] : part.slice(sep + 1).split(",");
  }
  return table;
})();

const EXPRESSION_TYPES = new Set<string>([
  "ArrayExpression",
  "AssignmentExpression",
  "BinaryExpression",
  "CallExpression",
  "ConditionalExpression",
  "FunctionExpression",
  "Identifier",
  "StringLiteral",
  "NumericLiteral",
  "NullLiteral",
  "BooleanLiteral",
  "RegExpLiteral",
  "LogicalExpression",
  "MemberExpression",
  "NewExpression",
  "ObjectExpression",
  "SequenceExpression",
  "ParenthesizedExpression",
  "ThisExpression",
  "UnaryExpression",
  "UpdateExpression",
  "ArrowFunctionExpression",
  "ClassExpression",
  "MetaProperty",
  "TaggedTemplateExpression",
  "TemplateLiteral",
  "YieldExpression",
  "AwaitExpression",
  "ImportExpression",
  "BigIntLiteral",
  "OptionalMemberExpression",
  "OptionalCallExpression",
  "TypeCastExpression",
  "JSXElement",
  "JSXFragment",
  "BindExpression",
  "DoExpression",
  "ModuleExpression",
  "TopicReference",
  "TSInstantiationExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "TSNonNullExpression",
]);

const STATEMENT_TYPES = new Set<string>([
  "BlockStatement",
  "BreakStatement",
  "ContinueStatement",
  "DebuggerStatement",
  "DoWhileStatement",
  "EmptyStatement",
  "ExpressionStatement",
  "ForInStatement",
  "ForStatement",
  "FunctionDeclaration",
  "IfStatement",
  "LabeledStatement",
  "ReturnStatement",
  "SwitchStatement",
  "ThrowStatement",
  "TryStatement",
  "VariableDeclaration",
  "WhileStatement",
  "WithStatement",
  "ClassDeclaration",
  "ExportAllDeclaration",
  "ExportDefaultDeclaration",
  "ExportNamedDeclaration",
  "ForOfStatement",
  "ImportDeclaration",
  "DeclareClass",
  "DeclareFunction",
  "DeclareInterface",
  "DeclareModule",
  "DeclareModuleExports",
  "DeclareTypeAlias",
  "DeclareOpaqueType",
  "DeclareVariable",
  "DeclareExportDeclaration",
  "DeclareExportAllDeclaration",
  "InterfaceDeclaration",
  "OpaqueType",
  "TypeAlias",
  "EnumDeclaration",
  "StructDeclaration",
  "TSDeclareFunction",
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSEnumDeclaration",
  "TSModuleDeclaration",
  "TSImportEqualsDeclaration",
  "TSExportAssignment",
  "TSNamespaceExportDeclaration",
]);

export function isExpressionNode(node: { type?: unknown } | null | undefined): node is Expression {
  const type = node?.type;
  return typeof type === "string" && EXPRESSION_TYPES.has(type);
}

export function isStatementNode(node: { type?: unknown } | null | undefined): node is Statement {
  const type = node?.type;
  return typeof type === "string" && STATEMENT_TYPES.has(type);
}

/**
 * Deep AST clone for node children (shares non-node metadata like loc/extra,
 * matching @babel/types cloneNode(node, true) for Babel ASTs).
 */
export function cloneAstNode<T extends { type: string }>(node: T, deep: boolean): T {
  const out = { ...node } as T;
  if (!deep) return out;
  const keys = VISITOR_KEYS[node.type];
  if (keys === undefined) return out;
  const src = node as unknown as Record<string, unknown>;
  const dst = out as unknown as Record<string, unknown>;
  for (const key of keys) {
    const value = src[key];
    if (Array.isArray(value)) {
      dst[key] = value.map((item) => {
        if (
          item !== null &&
          typeof item === "object" &&
          typeof (item as { type?: unknown }).type === "string"
        ) {
          return cloneAstNode(item as { type: string }, true);
        }
        return item;
      });
    } else if (
      value !== null &&
      typeof value === "object" &&
      typeof (value as { type?: unknown }).type === "string"
    ) {
      dst[key] = cloneAstNode(value as { type: string }, true);
    }
  }
  return out;
}

/**
 * Babel 节点字段的类型化取值。
 *
 * 字段名与字段类型都从 `@babel/types` 的 `Node` 联合推导，不手写字段表；字段名
 * 拼错（如 `nodeField(node, "lft")`）是类型错误。运行时只是一次普通属性读取，
 * 不加载 @babel/types（与文件头约定一致）。
 */
type KeysOfUnion<T> = T extends unknown ? keyof T : never;
type FieldValueOf<T, F extends PropertyKey> = T extends unknown
  ? F extends keyof T ? T[F] : never
  : never;

/**
 * `Node` 联合上任一节点类型声明的字段名并集。
 *
 * 不写成 `keyof UnionToIntersection<Node>`：各节点类型的 `type` 判别字段是互斥
 * 字面量，交集被 TS 归约成 `never`（`keyof never` = `string | number | symbol`），
 * 拼错的字段名会静默通过。这里按联合逐成员取 `keyof` 再并起来。
 */
export type NodeField = KeysOfUnion<Node>;

/** 字段 `F` 在 `Node` 联合上所有声明了它的节点类型里的取值类型并集。 */
export type FieldValue<F extends NodeField> = FieldValueOf<Node, F>;

/** 读 Babel 节点的字段；与 `setNodeField` 一样只在实现里做一次 `Record` 强转。 */
export function nodeField<F extends NodeField>(node: Node, field: F): FieldValue<F> | undefined {
  return (node as unknown as Record<string, unknown>)[field] as FieldValue<F> | undefined;
}

/** 写 Babel 节点的字段（字段名与字段类型同样从 `Node` 联合推导）。 */
export function setNodeField<F extends NodeField>(
  node: Node,
  field: F,
  value: FieldValue<F>,
): void {
  (node as unknown as Record<string, unknown>)[field] = value;
}
