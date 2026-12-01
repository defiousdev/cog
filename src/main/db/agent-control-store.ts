import type Database from 'better-sqlite3'
import type { ProjectAgentControl } from '../../shared/types'

const KEY = 'agentControl'

/**
 * Per-project "may the orchestrator manage other agents" flag, stored next to
 * the autonomy session in project_settings. Off unless the author turns it on.
 */
export class AgentControlStore {
  private getStmt: Database.Statement
  private setStmt: Database.Statement

  constructor(db: Database.Database) {
    this.getStmt = db.prepare('SELECT value FROM project_settings WHERE key = ?')
    this.setStmt = db.prepare(
      `INSERT INTO project_settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    )
  }

  get(): ProjectAgentControl {
    const row = this.getStmt.get(KEY) as { value: string } | undefined
    if (!row) return { enabled: false }
    try {
      return { enabled: JSON.parse(row.value)?.enabled === true }
    } catch {
      return { enabled: false }
    }
  }

  isEnabled(): boolean {
    return this.get().enabled
  }

  set(enabled: boolean): ProjectAgentControl {
    const value: ProjectAgentControl = { enabled: enabled === true }
    this.setStmt.run(KEY, JSON.stringify(value))
    return value
  }
}
