/** Client plugin entry for DSH Web/Desktop. */
import type { Context } from '@deepseek-ai/cordis'
import { applyMemoryClient } from '../client/index.tsx'

export const inject = ['slots', 'locale', 'remote', 'sidebarRight', 'sidebarRightTabs']

export function apply(ctx: Context): void {
  applyMemoryClient(ctx)
}

export default { inject, apply }
