/** Shared low-level Win32 process, stdio, and Job Object primitives. */

export { ERROR_INSUFFICIENT_BUFFER } from './abi.ts'
export * from './errors.ts'
export {
  allocPtrSlot,
  allocUint32,
  decodePtr,
  decodeUint32,
  extendWin32ProcessBindings,
  isNullPtr,
  loadWin32ProcessBindings,
  throwLastError,
  throwWin32,
} from './ffi.ts'
export type {
  CurrentTokenProcessBindings,
  NativePtr,
  Win32ProcessBindings,
} from './ffi.ts'
export {
  closeHandleChecked,
  DEFAULT_JOB_MEMORY_LIMIT_MB,
  drainPipe,
  isJobEmpty,
  JOB_MEMORY_CEILING_CONFIG_FILES,
  JOB_MEMORY_CEILING_CONFIG_KEY,
  JOB_MEMORY_LIMIT_ENV,
  jobMemoryCeilingNotice,
  pollProcessExit,
  probeCurrentTokenJobSupport,
  queryPressedJobMemoryCeiling,
  resolveJobMemoryCeilingMB,
  setJobMemoryCeilingConfigRoot,
  spawnInheritedJobProcess,
  spawnCurrentTokenJobProcess,
  spawnPipedProcess,
  terminateJob,
  waitForProcessExit,
} from './process.ts'
export type {
  CurrentTokenStdioFileDescriptors,
  CurrentTokenProcessSpawnOptions,
  JobMemoryCeilingReading,
  SpawnedJobProcess,
  SpawnedPipedProcess,
} from './process.ts'
