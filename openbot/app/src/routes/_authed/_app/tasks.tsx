import { createFileRoute, Outlet } from "@tanstack/react-router";
import { z } from "zod";
import { TasksScreen } from "@/components/shell/tasks-screen";

/**
 * Tasks: what needs the person, their tasks, their Bots' suggestions and work. A task opens over
 * it. `?new=true` is the menu drawer's New task action landing here: the sheet opens over Tasks,
 * and closing it clears the parameter (Back closes it too).
 */
export const Route = createFileRoute("/_authed/_app/tasks")({
  validateSearch: z.object({ new: z.boolean().optional() }),
  component: TasksRoute,
});

function TasksRoute() {
  const { new: adding } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <>
      <TasksScreen
        adding={adding === true}
        onAddingChange={(open) => {
          if (!open) void navigate({ search: {}, replace: true });
        }}
      />
      <Outlet />
    </>
  );
}
