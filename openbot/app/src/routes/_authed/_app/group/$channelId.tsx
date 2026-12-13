import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useMemo } from "react";
import { BotPausedBanner } from "@/components/bot-profile/pause-banner";
import { GroupChat } from "@/components/channels/group-chat";
import { GroupPeopleButton } from "@/components/channels/group-people";
import { usePageChrome } from "@/components/shell/page-chrome";
import { LoadingState } from "@/components/shell/route-states";
import { useMarkOpenChannelRead } from "@/lib/channels/mark-read";
import { channelQueryOptions } from "@/lib/channels/queries";

/**
 * A conversation with several Bots. The channel is an ordinary channel with
 * more than one Bot. Page chrome like a single-Bot conversation (unit K,
 * audit B-D1): the shell's back disc and title pill name it, People sits in
 * the actions disc's place, and no second header hides under the shell's.
 */
export const Route = createFileRoute("/_authed/_app/group/$channelId")({
  component: RouteComponent,
});

function RouteComponent() {
  const { channelId } = Route.useParams();
  const channel = useQuery(channelQueryOptions(channelId));
  useMarkOpenChannelRead(channelId);
  const title = channel.data?.name ?? "Group";
  const actions = useMemo(
    () => <GroupPeopleButton channelId={channelId} />,
    [channelId],
  );
  usePageChrome({ title, column: "phone", actions });

  if (channel.isPending)
    return (
      <div className="pt-[88px]">
        <LoadingState label="Loading group" rows={3} />
      </div>
    );
  if (channel.error || !channel.data)
    return (
      <div className="flex flex-1 items-center justify-center px-6 pt-[88px] text-center">
        <p className="type-sub text-duet-red" role="alert">
          Couldn&apos;t load this group. Reload the page.
        </p>
      </div>
    );
  return (
    <div className="flex h-full min-h-0 flex-col pt-[88px]">
      <h1 className="sr-only">{title}</h1>
      {(channel.data.agentIds ?? []).map((agentId) => (
        <BotPausedBanner agentId={agentId} key={agentId} />
      ))}
      {/* Remounted per channel so one group's transcript never flashes in another. */}
      <GroupChat channelId={channelId} key={channelId} />
    </div>
  );
}
