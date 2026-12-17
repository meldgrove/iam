import type { GroupConnection, ProfileDetail, ProfileRow, TeamDetail, TeamRow } from "@iam/shared/api/iam";
import { api } from "@/lib/api";

export const teamsQuery = { queryKey: ["teams"], queryFn: () => api.get<TeamRow[]>("/teams") };

export const teamQuery = (id: number) => ({
  queryKey: ["teams", id],
  queryFn: () => api.get<TeamDetail>(`/teams/${id}`),
});

export const profilesQuery = { queryKey: ["profiles"], queryFn: () => api.get<ProfileRow[]>("/profiles") };

export const profileQuery = (id: number) => ({
  queryKey: ["profiles", id],
  queryFn: () => api.get<ProfileDetail>(`/profiles/${id}`),
});

/** Account connections with the groups a team or profile can choose. */
export const groupConnectionsQuery = {
  queryKey: ["group-connections"],
  queryFn: () => api.get<GroupConnection[]>("/group-connections"),
};
