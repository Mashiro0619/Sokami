import type { GeneratedCommitMessage } from "@sokami/host-git/protocol";
import { createStore } from "@sokami/store";

interface Draft {
  readonly message: string;
  readonly revision: number;
  readonly generated?: GeneratedCommitMessage;
  readonly suggestion?: GeneratedCommitMessage;
}

/** One owner per project/worktree and desktop window. Edits remain available across tab unmounts. */
export class CommitDraft {
  readonly source = createStore<Draft>({ message: "", revision: 0 });
  edit(message: string) {
    const current = this.source.getSnapshot();
    this.source.set({
      message,
      revision: current.revision + 1,
      ...(current.suggestion ? { suggestion: current.suggestion } : {}),
    });
  }
  receive(revision: number, generated: GeneratedCommitMessage) {
    const current = this.source.getSnapshot();
    if (current.revision !== revision || current.message !== "") {
      this.source.set({ ...current, suggestion: generated });
      return false;
    }
    this.source.set({ revision: current.revision + 1, message: generated.message, generated });
    return true;
  }
  resolveSuggestion(accept: boolean) {
    const { suggestion, ...current } = this.source.getSnapshot();
    if (!suggestion) return;
    this.source.set(
      accept ? { revision: current.revision + 1, message: suggestion.message, generated: suggestion } : current,
    );
  }
  committed(revision: number) {
    const current = this.source.getSnapshot();
    if (current.revision === revision) this.source.set({ message: "", revision: revision + 1 });
  }
}

export function createCommitDrafts() {
  const drafts = new Map<string, CommitDraft>();
  return (projectPath: string | null, workspacePath: string | null) => {
    const key = JSON.stringify([projectPath, workspacePath]);
    let draft = drafts.get(key);
    if (!draft) {
      draft = new CommitDraft();
      drafts.set(key, draft);
    }
    return draft;
  };
}
