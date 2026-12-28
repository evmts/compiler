import type {
  Ast,
  CompileOutputJson,
  CompilerError,
  ContractBytecode,
  ContractBytecodeJson,
  ContractState,
  SourceArtifactsJson,
} from "../../build";

export type CompilerLanguage = "solidity" | "yul" | "vyper";
export type LoggingLevel = "silent" | "error" | "warn" | "info";
export type ResolveConflictStrategy = "safe" | "replace";
export type SeverityLevel = "error" | "warning" | "info";
export type VyperOptimizationMode = "gas" | "codesize" | "none";

type WithPathKey<TPath, TValue> = TValue extends SourceArtifacts<infer _>
  ? SourceArtifacts<Extract<TPath, string>>
  : TValue;

type ReadonlyRecord<K extends PropertyKey, V> = Readonly<{
  [P in K]: WithPathKey<P, V>;
}>;

type ReadonlyPartialRecord<K extends PropertyKey, V> = Readonly<
  Partial<{ [P in K]: WithPathKey<P, V> }>
>;

type ArtifactMap<
  THasErrors extends boolean,
  TPaths extends readonly string[] | undefined
> = TPaths extends readonly string[]
  ? THasErrors extends false
    ? ReadonlyRecord<TPaths[number], SourceArtifacts>
    : ReadonlyPartialRecord<TPaths[number], SourceArtifacts>
  : THasErrors extends false
    ? ReadonlyRecord<string, SourceArtifacts>
    : ReadonlyPartialRecord<string, SourceArtifacts>;

type ArtifactValue<
  THasErrors extends boolean,
  TPaths extends readonly string[] | undefined
> = TPaths extends readonly string[]
  ? SourceArtifacts<TPaths[number]> | undefined
  : THasErrors extends false
    ? SourceArtifacts
    : SourceArtifacts | undefined;

export declare class CompileOutput<
  THasErrors extends boolean = boolean,
  TSourcePaths extends readonly string[] | undefined = string[] | undefined
> {
  constructor();
  get artifactsJson(): Record<string, unknown>;
  get artifacts(): ArtifactMap<THasErrors, TSourcePaths>;
  get artifact(): ArtifactValue<THasErrors, TSourcePaths>;
  get errors(): THasErrors extends true
    ? ReadonlyArray<CompilerError>
    : undefined;
  get diagnostics(): Array<CompilerError>;
  hasCompilerErrors(): this is CompileOutput<true, TSourcePaths>;
  toJson(): CompileOutputJson;
}

type BytecodeKey = "creationBytecode" | "deployedBytecode";

type MutableContractStateKeys = Exclude<keyof ContractState, "name">;

type ContractStateInput = { name: string } & {
  [Key in MutableContractStateKeys]?:
    | ContractState[Key]
    | (Key extends BytecodeKey ? ContractBytecode : never)
    | null
    | undefined;
};

type GetterValue<Key, Value> = Value extends null | undefined
  ? null
  : Key extends BytecodeKey
    ? ContractBytecode
    : Value;

export type ContractStateMap = {
  [Key in MutableContractStateKeys]?: GetterValue<Key, ContractState[Key]> | undefined;
};

type FullyDefinedMap = Required<ContractStateMap>;

export type FieldValue<
  Map extends ContractStateMap,
  Key extends MutableContractStateKeys
> = Key extends keyof Map ? GetterValue<Key, Map[Key]> : null;

type SnapshotValue<Key, Value> = Value extends null | undefined
  ? never
  : Key extends BytecodeKey
    ? ContractBytecodeJson
    : Value;

/** A snapshot omits null fields and stores bytecode as plain arrays. */
export type ContractSnapshot<
  Name extends string,
  Map extends ContractStateMap
> = {
  name: Name;
} & {
  [Key in MutableContractStateKeys as null extends FieldValue<Map, Key>
    ? never
    : Key]: SnapshotValue<Key, FieldValue<Map, Key>>;
} & {
  [Key in MutableContractStateKeys as null extends FieldValue<Map, Key>
    ? Key
    : never]?: SnapshotValue<Key, FieldValue<Map, Key>>;
};

type StateMapFromInput<Input extends ContractStateInput> = {
  [Key in MutableContractStateKeys]: Key extends keyof Input
    ? GetterValue<Key, Input[Key]>
    : null;
};

type UpdateMap<
  Map extends ContractStateMap,
  Key extends MutableContractStateKeys,
  Value
> = Omit<Map, Key> & { [P in Key]: GetterValue<P, Value> };

export interface Contract<
  Name extends string = string,
  Map extends ContractStateMap = FullyDefinedMap
> {
  readonly __state?: ContractSnapshot<Name, Map>;
  readonly name: Name;
  readonly address: FieldValue<Map, "address">;
  readonly creationBytecode: FieldValue<Map, "creationBytecode">;
  readonly deployedBytecode: FieldValue<Map, "deployedBytecode">;
  readonly abi: FieldValue<Map, "abi">;
  readonly metadata: FieldValue<Map, "metadata">;
  readonly userdoc: FieldValue<Map, "userdoc">;
  readonly devdoc: FieldValue<Map, "devdoc">;
  readonly storageLayout: FieldValue<Map, "storageLayout">;
  readonly immutableReferences: FieldValue<Map, "immutableReferences">;
  readonly methodIdentifiers: FieldValue<Map, "methodIdentifiers">;
  readonly functionDebugData: FieldValue<Map, "functionDebugData">;
  readonly gasEstimates: FieldValue<Map, "gasEstimates">;
  readonly assembly: FieldValue<Map, "assembly">;
  readonly legacyAssembly: FieldValue<Map, "legacyAssembly">;
  readonly opcodes: FieldValue<Map, "opcodes">;
  readonly ir: FieldValue<Map, "ir">;
  readonly irOptimized: FieldValue<Map, "irOptimized">;
  readonly ewasm: FieldValue<Map, "ewasm">;
  readonly creationSourceMap: FieldValue<Map, "creationSourceMap">;
  withAddress(): Contract<Name, UpdateMap<Map, "address", undefined>>;
  withAddress<Next extends `0x${string}` | null | undefined>(
    address: Next
  ): Contract<Name, UpdateMap<Map, "address", Next>>;
  withCreationBytecode(): Contract<Name, UpdateMap<Map, "creationBytecode", undefined>>;
  withCreationBytecode<Next extends Uint8Array | string | null | undefined>(
    bytecode: Next
  ): Contract<Name, UpdateMap<Map, "creationBytecode", Next>>;
  withDeployedBytecode(): Contract<Name, UpdateMap<Map, "deployedBytecode", undefined>>;
  withDeployedBytecode<Next extends Uint8Array | string | null | undefined>(
    bytecode: Next
  ): Contract<Name, UpdateMap<Map, "deployedBytecode", Next>>;
  toJson(): ContractSnapshot<Name, Map>;
}

export interface ContractConstructor {
  new <StateInput extends ContractStateInput>(state: StateInput): Contract<
    StateInput["name"],
    StateMapFromInput<StateInput>
  >;
  /** Build a wrapper directly from Solc contract JSON (stringified or plain object). */
  fromSolcContractOutput(
    name: string,
    contract: object | string
  ): Contract<string, FullyDefinedMap>;
  readonly prototype: Contract;
}

export declare const Contract: ContractConstructor;

export declare class SourceArtifacts<TPath extends string = string> {
  constructor();
  get sourcePath(): TPath | null;
  get sourceId(): number | null;
  get solcVersion(): string | null;
  get ast(): Ast | undefined;
  get contracts(): Record<string, Contract<string, FullyDefinedMap>>;
  toJson(): SourceArtifactsJson;
}
