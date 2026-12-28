import { addLabel, graphql, markerComment, removeLabel, rest, type Comment } from '../github/client.ts';
import { COMPLIANCE_LABEL, COMPLIANCE_MARKER, TAKEOVER_MARKER, complianceComment, type PullRequest } from './rules.ts';

export async function closeWithComment(number: number, body: string): Promise<void> {
  await rest(`/issues/${number}/comments`, { method: 'POST', body: { body } });
  await rest(`/pulls/${number}`, { method: 'PATCH', body: { state: 'closed' } });
}

export function policyComment(number: number): Promise<Comment | undefined> {
  return markerComment(number, COMPLIANCE_MARKER);
}

export function takeoverAnnouncement(number: number): Promise<Comment | undefined> {
  return markerComment(number, TAKEOVER_MARKER);
}

export async function labeledBy(number: number, label: string): Promise<string | undefined> {
  const { repository } = await graphql<{
    repository: { pullRequest: { timelineItems: { nodes: { actor: { login: string } | null; label: { name: string } }[] } } };
  }>(
    `query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          timelineItems(itemTypes: [LABELED_EVENT], last: 100) {
            nodes { ... on LabeledEvent { actor { login } label { name } } }
          }
        }
      }
    }`,
    { number },
  );
  return repository.pullRequest.timelineItems.nodes.findLast((event) => event.label.name === label)?.actor?.login;
}

export async function announceTakeover(number: number, maintainer: string, body: string, existing: Comment | undefined): Promise<void> {
  if (existing === undefined) await rest(`/issues/${number}/comments`, { method: 'POST', body: { body } });
  else await rest(`/issues/comments/${existing.id}`, { method: 'PATCH', body: { body } });
  await rest(`/issues/${number}/assignees`, { method: 'POST', body: { assignees: [maintainer] } });
}

export async function withdrawTakeover(existing: Comment): Promise<void> {
  await rest(`/issues/comments/${existing.id}`, { method: 'DELETE' });
}

export async function livePullRequest(number: number): Promise<PullRequest & { labels: string[] }> {
  const { repository } = await graphql<{
    repository: {
      pullRequest: {
        title: string;
        body: string;
        labels: { nodes: { name: string }[] };
      };
    };
  }>(
    `query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          title body
          labels(first: 50) { nodes { name } }
        }
      }
    }`,
    { number },
  );
  const pr = repository.pullRequest;
  return {
    title: pr.title,
    body: pr.body,
    labels: pr.labels.nodes.map(({ name }) => name),
  };
}

export async function flag(number: number, found: readonly string[], labeled: boolean, existing: Comment | undefined): Promise<void> {
  const body = complianceComment(found);
  if (labeled && existing !== undefined) {
    if (existing.body !== body) await rest(`/issues/comments/${existing.id}`, { method: 'PATCH', body: { body } });
  } else {
    if (existing !== undefined) await rest(`/issues/comments/${existing.id}`, { method: 'DELETE' });
    await rest(`/issues/${number}/comments`, { method: 'POST', body: { body } });
  }
  if (!labeled) await addLabel(number, COMPLIANCE_LABEL);
}

export async function clear(number: number, existing: Comment | undefined): Promise<void> {
  if (existing !== undefined) await rest(`/issues/comments/${existing.id}`, { method: 'DELETE' });
  await removeLabel(number, COMPLIANCE_LABEL);
}
