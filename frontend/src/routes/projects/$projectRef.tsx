import { NEEDS_PUBLISH_COUNT } from '@/features/strings/lifecycle'
import { useEffect } from 'react'
import { createFileRoute, Outlet, notFound, redirect, useRouterState } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { AppHeader } from '@/components/layout/AppHeader'
import { AppShell } from '@/components/layout/AppShell'
import { ProjectSidebar } from '@/components/layout/ProjectSidebar'
import { SidebarInset, SidebarProvider, SidebarTrigger, useSidebar } from '@/components/ui/sidebar'
import { ActiveJobWatcher } from '@/components/active-job-watcher'
import { ApiError } from '@/lib/api/client'
import { canonicalProjectHref } from '@/lib/project-route'
import { projectQuery, projectsQuery, stringsQuery } from '@/lib/queries'
import { queryKeys } from '@/lib/query-keys'

export const Route = createFileRoute('/projects/$projectRef')({
  loader: async ({ params, context, location }) => {
    try {
      const project = await context.queryClient.ensureQueryData(projectQuery(params.projectRef))
      if (params.projectRef !== project.slug) {
        context.queryClient.setQueryData(queryKeys.projects.detail(project.slug), project)
        throw redirect({
          href: canonicalProjectHref(location.pathname, location.href, params.projectRef, project.slug),
          replace: true,
        })
      }
      return project
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) throw notFound()
      throw err
    }
  },
  component: ProjectLayout,
  notFoundComponent: () => (
    <AppShell>
      <div className="flex h-64 items-center justify-center text-muted-foreground">
        Project not found
      </div>
    </AppShell>
  ),
})

function CloseMobileSidebarOnNavigate() {
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const { setOpenMobile } = useSidebar()

  useEffect(() => {
    setOpenMobile(false)
  }, [pathname, setOpenMobile])

  return null
}

function ProjectLayout() {
  const { projectRef } = Route.useParams()
  const { data: project } = useQuery(projectQuery(projectRef))
  const { data: projects } = useQuery(projectsQuery())
  const { data: pendingStrings } = useQuery({
    ...stringsQuery(projectRef, NEEDS_PUBLISH_COUNT),
    enabled: Boolean(project),
  })

  if (!project) return null

  return (
    <SidebarProvider className="flex h-svh min-h-0 flex-col overflow-hidden">
      <CloseMobileSidebarOnNavigate />
      <AppHeader leading={<SidebarTrigger />} title={project.name} />
      <div className="flex min-h-0 flex-1">
        <ProjectSidebar
          project={project}
          projects={projects}
          pendingCount={pendingStrings?.total ?? 0}
        />
        <SidebarInset className="min-h-0 overflow-hidden">
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <ActiveJobWatcher />
            <Outlet />
          </div>
        </SidebarInset>
      </div>
    </SidebarProvider>
  )
}
