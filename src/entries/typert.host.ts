import {
  buildMemoryRemoteDescriptors,
  MEMORY_REMOTE_PACKAGE,
  MEMORY_REMOTE_SERVICE,
} from '../contracts/remote-schema.ts'

/** Host-side Typert Remote descriptor consumed by the DSH Settings UI. */
export const TYPERT = {
  package: MEMORY_REMOTE_PACKAGE,
  face: 'host' as const,
  schemas: [],
  invocations: buildMemoryRemoteDescriptors(),
  model: {
    services: [{
      description: 'Inspect and operate @shuind/hybrid-memory spaces, pure dialogues, and rollback snapshots.',
      summary: 'DSH Memory remote control.',
      tags: [],
      jsDoc: '',
      key: MEMORY_REMOTE_SERVICE,
      exportName: 'DshMemoryRemote',
      members: [],
      types: [],
    }],
    events: [],
    objects: [],
  },
}

export default TYPERT
