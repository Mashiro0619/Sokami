// Membership is the set of local connections that requested the desktop manifest.
// Reports are per connection and deployment, independent of the compiled revision.
import { SokamiError } from "@sokami/contracts";
import type { ConnectionId } from "@sokami/host-rpc";
import { type DesktopMountReport, type PluginDesktopBundle, PluginErrorCode } from "./protocol.ts";

interface Vote {
  rev: number;
  deployment: number;
  members: ReadonlySet<ConnectionId>;
  reports: Map<ConnectionId, DesktopMountReport>;
  resolve(): void;
  reject(error: Error): void;
}

export class DesktopDeployments {
  private serial = 0;
  private readonly connections = new Set<ConnectionId>();
  private readonly votes = new Map<string, Vote>();
  private readonly confirmed = new Map<string, Map<ConnectionId, DesktopMountReport>>();
  next(): number {
    return ++this.serial;
  }
  join(connection: ConnectionId) {
    if (this.connections.has(connection)) return false;
    this.connections.add(connection);
    return true;
  }
  capture() {
    return new Set(this.connections);
  }
  forget(id: string) {
    this.confirmed.delete(id);
  }
  leave(connection: ConnectionId) {
    if (!this.connections.delete(connection)) return false;
    for (const reports of this.confirmed.values()) reports.delete(connection);
    for (const [id, vote] of this.votes)
      if (vote.members.has(connection)) {
        vote.reject(
          new SokamiError(PluginErrorCode.loadFailed, `A window disconnected during desktop deployment of "${id}".`),
        );
      }
    return true;
  }
  dispose() {
    for (const vote of this.votes.values())
      vote.reject(new SokamiError(PluginErrorCode.canceled, "Plugin manager is closing."));
    this.connections.clear();
    this.confirmed.clear();
  }
  report(connection: ConnectionId, report: DesktopMountReport, published?: PluginDesktopBundle): boolean {
    if (!this.connections.has(connection)) return false;
    const vote = this.votes.get(report.id);
    if (vote && report.deployment === vote.deployment && report.rev === vote.rev) {
      if (!vote.members.has(connection) || vote.reports.has(connection)) return false;
      vote.reports.set(connection, report);
      if (!report.ok)
        vote.reject(
          new SokamiError(PluginErrorCode.loadFailed, report.error || `Window failed to mount "${report.id}".`),
        );
      else if (vote.reports.size === vote.members.size) vote.resolve();
      return true;
    }
    if (published?.deployment !== report.deployment || published.rev !== report.rev) return false;
    const reports = this.confirmed.get(report.id) ?? new Map<ConnectionId, DesktopMountReport>();
    reports.set(connection, report);
    this.confirmed.set(report.id, reports);
    return true;
  }
  async confirm(
    id: string,
    rev: number,
    deployment: number,
    members: ReadonlySet<ConnectionId>,
    send: () => void,
    timeoutMs = 30_000,
  ) {
    const completed = Promise.withResolvers<void>();
    const vote: Vote = {
      rev,
      deployment,
      members,
      reports: new Map(),
      resolve: completed.resolve,
      reject: completed.reject,
    };
    if (!members.size) return vote.reports;
    for (const member of members)
      if (!this.connections.has(member)) {
        throw new SokamiError(PluginErrorCode.loadFailed, `A window disconnected while preparing "${id}".`);
      }
    this.votes.set(id, vote);
    const timer = setTimeout(
      () =>
        vote.reject(
          new SokamiError(
            PluginErrorCode.loadFailed,
            `Desktop deployment of "${id}" timed out (${vote.reports.size}/${members.size}).`,
          ),
        ),
      timeoutMs,
    );
    try {
      try {
        send();
      } catch (error) {
        completed.reject(error);
      }
      await completed.promise;
      return vote.reports;
    } finally {
      clearTimeout(timer);
      this.votes.delete(id);
    }
  }
  publish(id: string, reports: Map<ConnectionId, DesktopMountReport>) {
    for (const connection of reports.keys()) if (!this.connections.has(connection)) reports.delete(connection);
    this.confirmed.set(id, reports);
  }
  summary(id: string, bundle?: PluginDesktopBundle) {
    const reports = Array.from(this.confirmed.get(id)?.values() ?? []).filter(
      (report) => report.deployment === bundle?.deployment,
    );
    const error = reports.find((report) => !report.ok);
    const count = reports.filter((report) => report.ok).length;
    const pending = this.votes.get(id);
    return {
      loaded: !!bundle && this.connections.size > 0 && this.connections.size === count,
      count,
      windows: this.connections.size,
      error,
      pending: pending
        ? {
            deployment: pending.deployment,
            confirmed: Array.from(pending.reports.values()).filter((r) => r.ok).length,
            windows: pending.members.size,
          }
        : undefined,
    };
  }
}
