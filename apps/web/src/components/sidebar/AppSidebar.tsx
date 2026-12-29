import { Skeleton } from "~/components/ui/skeleton";
import { SidebarContent, SidebarGroup, useSidebar } from "~/components/ui/sidebar";
import { useBoard } from "~/state/queries";
import { AttentionSection } from "./AttentionSection";
import { ProjectsSection } from "./ProjectsSection";
import { SidebarBrandRow } from "./SidebarBrandRow";
import { SidebarFooterMenu } from "./SidebarFooterMenu";
import { SidebarPhoneActions } from "./SidebarPhoneActions";
import { SidebarRailContent } from "./SidebarRailContent";
import { ViewsSection } from "./ViewsSection";

/** Sidebar contents: brand row, "Needs attention", saved views, "Projects" and the footer menu, or the rail. */
export function AppSidebar() {
  const board = useBoard().data;
  const { rail } = useSidebar();
  if (rail)
    return (
      <>
        <SidebarBrandRow />
        <SidebarRailContent board={board} />
        <SidebarFooterMenu />
      </>
    );
  return (
    <>
      <SidebarBrandRow />
      <SidebarContent>
        {board ? (
          <>
            <SidebarPhoneActions />
            <AttentionSection tasks={board.tasks} projects={board.projects} />
            <ViewsSection />
            <ProjectsSection board={board} />
          </>
        ) : (
          <SidebarGroup aria-busy>
            <Skeleton className="mx-2 my-2.5 h-3 w-20" />
            {[0, 1, 2, 3].map((row) => (
              <div key={row} className="flex h-8 items-center gap-2 px-2.5">
                <Skeleton className="size-4" />
                <Skeleton className="h-3 w-28" />
              </div>
            ))}
          </SidebarGroup>
        )}
      </SidebarContent>
      <SidebarFooterMenu />
    </>
  );
}
