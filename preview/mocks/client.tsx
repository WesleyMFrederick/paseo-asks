import { listAnswer } from "../../shared/asks";
import { asks, workspaces } from "../fixtures";

type Contract = { name: string };

export function useRpc(contract: Contract) {
  return async (input: any): Promise<any> => {
    if (contract.name === "asks.list") {
      // As the server does: closed asks only with `includeClosed`; the latest relay per reader counts closed ones too.
      if (input.workspaceId) return listAnswer(asks.filter((ask) => ask.workspaceId === input.workspaceId), input.includeClosed);
      return { ...listAnswer(asks, input.includeClosed), workspaceNames: workspaces };
    }
    if (contract.name === "asks.discuss") return { agentId: "side-chat", created: true };
    const ask = asks.find((candidate) => candidate.workspaceId === input.workspaceId && candidate.id === input.id)!;
    return { ask, delivery: "sent" as const };
  };
}

export async function openExternalUrl(url: string) {
  console.log("openExternalUrl", url);
}
