import type { MembershipRole, Prisma, RoleCode } from "@prisma/client";
import type { z } from "zod";
import { prisma } from "../../lib/prisma.js";
import type { Actor } from "../../lib/authorization.js";
import { hasPermission, isSuperAdmin } from "../../lib/authorization.js";
import {
  AppError,
  badRequest,
  conflict,
  forbidden,
  notFound,
} from "../../lib/errors.js";
import { hashPassword } from "../../lib/password.js";
import { AUDIT_ACTIONS, writeAuditLog } from "../../lib/audit.js";
import { PERMISSIONS } from "../../lib/permissions.js";
import { getActiveTeamIds } from "../../lib/scope.js";
import {
  DESIGNATION_ROLE_CODES,
  type createSalesExecutiveSchema,
  type createUserSchema,
  type listUsersQuerySchema,
  type updateUserDesignationSchema,
  type updateUserPasswordSchema,
  type updateUserRoleSchema,
  type updateUserSchema,
  type updateUserStatusSchema,
} from "./schemas.js";

type CreateUserInput = z.infer<typeof createUserSchema>;
type UpdateUserInput = z.infer<typeof updateUserSchema>;
type UpdateStatusInput = z.infer<typeof updateUserStatusSchema>;
type UpdatePasswordInput = z.infer<typeof updateUserPasswordSchema>;
type UpdateRoleInput = z.infer<typeof updateUserRoleSchema>;
type UpdateDesignationInput = z.infer<typeof updateUserDesignationSchema>;
type DesignationRole = (typeof DESIGNATION_ROLE_CODES)[number];

function isDesignationRole(code: RoleCode): code is DesignationRole {
  return (DESIGNATION_ROLE_CODES as readonly RoleCode[]).includes(code);
}
type CreateSalesExecutiveInput = z.infer<typeof createSalesExecutiveSchema>;
type ListQuery = z.infer<typeof listUsersQuerySchema>;

const userPublicSelect = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
  role: { select: { id: true, code: true, name: true } },
} satisfies Prisma.UserSelect;

function membershipRoleFor(roleCode: RoleCode): MembershipRole {
  switch (roleCode) {
    case "TEAM_LEAD":
      return "TEAM_LEAD";
    case "SALES_EXECUTIVE":
      return "SALES_EXECUTIVE";
    case "SALES_SUPPORT_EXECUTIVE":
      return "SALES_SUPPORT_EXECUTIVE";
    default:
      return "MEMBER";
  }
}

function mapListUser(
  user: {
    id: string;
    email: string;
    firstName: string;
    lastName: string;
    isActive: boolean;
    createdAt: Date;
    updatedAt: Date;
    role: { id: string; code: RoleCode; name: string };
    teamMemberships: Array<{
      id: string;
      roleInTeam: MembershipRole;
      isActive: boolean;
      team: { id: string; name: string };
    }>;
    salesExecutiveProfile: {
      id: string;
      displayName: string;
      archivedAt: Date | null;
      team: { id: string; name: string };
    } | null;
  },
) {
  const activeMembership = user.teamMemberships[0] ?? null;
  const profile = user.salesExecutiveProfile;
  let profileStatus: "created" | "missing" | "n_a" = "n_a";
  if (user.role.code === "SALES_EXECUTIVE") {
    profileStatus = profile && !profile.archivedAt ? "created" : "missing";
  }

  return {
    id: user.id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    isActive: user.isActive,
    role: user.role,
    team: activeMembership
      ? {
          id: activeMembership.team.id,
          name: activeMembership.team.name,
          membershipId: activeMembership.id,
          roleInTeam: activeMembership.roleInTeam,
        }
      : null,
    profileStatus,
    profile: profile
      ? {
          id: profile.id,
          displayName: profile.displayName,
          archivedAt: profile.archivedAt,
          team: profile.team,
        }
      : null,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

async function resolveRole(roleCode: RoleCode) {
  const role = await prisma.role.findUnique({ where: { code: roleCode } });
  if (!role) throw badRequest("The selected role could not be found.");
  return role;
}

async function assertEmailAvailable(email: string, excludeUserId?: string) {
  const existing = await prisma.user.findFirst({
    where: {
      email,
      deletedAt: null,
      ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
    },
    select: { id: true, role: { select: { code: true } }, salesExecutiveProfile: { select: { id: true } } },
  });
  if (!existing) return;
  throw conflict("An account with this email already exists.");
}

async function assertTeamActive(teamId: string) {
  const team = await prisma.team.findFirst({
    where: { id: teamId, archivedAt: null },
  });
  if (!team) throw notFound("The selected team could not be found.");
  return team;
}

async function ensureTeamMembership(
  tx: Prisma.TransactionClient,
  actorId: string,
  userId: string,
  teamId: string,
  roleInTeam: MembershipRole,
) {
  const active = await tx.teamMembership.findFirst({
    where: {
      teamId,
      userId,
      isActive: true,
      endedAt: null,
    },
  });
  if (active) return active;

  const membership = await tx.teamMembership.create({
    data: {
      teamId,
      userId,
      roleInTeam,
      isActive: true,
    },
  });

  await writeAuditLog(
    {
      actorId,
      action: AUDIT_ACTIONS.TEAM_MEMBER_ADDED,
      entityType: "TeamMembership",
      entityId: membership.id,
      metadata: { teamId, userId, roleInTeam },
    },
    tx,
  );

  return membership;
}

async function revokeRefreshTokens(
  userId: string,
  client: Prisma.TransactionClient | typeof prisma = prisma,
) {
  await client.refreshToken.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

export async function listUsers(_actor: Actor, query: ListQuery) {
  const where: Prisma.UserWhereInput = {
    deletedAt: null,
  };

  if (query.search) {
    where.OR = [
      { email: { contains: query.search, mode: "insensitive" } },
      { firstName: { contains: query.search, mode: "insensitive" } },
      { lastName: { contains: query.search, mode: "insensitive" } },
    ];
  }
  if (query.roleCode) where.role = { code: query.roleCode };
  if (query.isActive !== undefined) where.isActive = query.isActive;
  if (query.teamId) {
    where.teamMemberships = {
      some: {
        teamId: query.teamId,
        isActive: true,
        endedAt: null,
      },
    };
  }
  if (query.profileStatus === "created") {
    where.role = { code: "SALES_EXECUTIVE" };
    where.salesExecutiveProfile = { is: { archivedAt: null } };
  } else if (query.profileStatus === "missing") {
    where.role = { code: "SALES_EXECUTIVE" };
    where.salesExecutiveProfile = { is: null };
  } else if (query.profileStatus === "n_a") {
    where.role = { code: { not: "SALES_EXECUTIVE" } };
  }

  const [total, rows] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({
      where,
      select: {
        ...userPublicSelect,
        teamMemberships: {
          where: { isActive: true, endedAt: null },
          take: 1,
          orderBy: { startedAt: "desc" },
          select: {
            id: true,
            roleInTeam: true,
            isActive: true,
            team: { select: { id: true, name: true } },
          },
        },
        salesExecutiveProfile: {
          select: {
            id: true,
            displayName: true,
            archivedAt: true,
            team: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { [query.sort]: query.order },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
  ]);

  return {
    page: query.page,
    pageSize: query.pageSize,
    total,
    users: rows.map(mapListUser),
  };
}

export async function getUser(_actor: Actor, userId: string) {
  const user = await prisma.user.findFirst({
    where: { id: userId, deletedAt: null },
    select: {
      ...userPublicSelect,
      teamMemberships: {
        where: { isActive: true, endedAt: null },
        orderBy: { startedAt: "desc" },
        select: {
          id: true,
          roleInTeam: true,
          isActive: true,
          startedAt: true,
          team: { select: { id: true, name: true, description: true } },
        },
      },
      salesExecutiveProfile: {
        select: {
          id: true,
          displayName: true,
          employeeCode: true,
          archivedAt: true,
          createdAt: true,
          updatedAt: true,
          team: { select: { id: true, name: true } },
          assignments: {
            where: { status: "ACTIVE" },
            take: 1,
            orderBy: { startedAt: "desc" },
            select: {
              id: true,
              status: true,
              startedAt: true,
              commando: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true,
                },
              },
            },
          },
        },
      },
    },
  });

  if (!user) throw notFound("User not found");

  const activeMembership = user.teamMemberships[0] ?? null;
  const profile = user.salesExecutiveProfile;
  const currentAssignment = profile?.assignments[0] ?? null;

  let profileStatus: "created" | "missing" | "n_a" = "n_a";
  if (user.role.code === "SALES_EXECUTIVE") {
    profileStatus = profile && !profile.archivedAt ? "created" : "missing";
  }

  return {
    id: user.id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    isActive: user.isActive,
    role: user.role,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    team: activeMembership
      ? {
          id: activeMembership.team.id,
          name: activeMembership.team.name,
          description: activeMembership.team.description,
          membershipId: activeMembership.id,
          roleInTeam: activeMembership.roleInTeam,
          startedAt: activeMembership.startedAt,
        }
      : null,
    memberships: user.teamMemberships.map((m) => ({
      id: m.id,
      roleInTeam: m.roleInTeam,
      startedAt: m.startedAt,
      team: m.team,
    })),
    profileStatus,
    profile: profile
      ? {
          id: profile.id,
          displayName: profile.displayName,
          employeeCode: profile.employeeCode,
          archivedAt: profile.archivedAt,
          createdAt: profile.createdAt,
          updatedAt: profile.updatedAt,
          team: profile.team,
          currentAssignment: currentAssignment
            ? {
                id: currentAssignment.id,
                status: currentAssignment.status,
                startedAt: currentAssignment.startedAt,
                commando: currentAssignment.commando,
              }
            : null,
        }
      : null,
  };
}

export async function getUserProfile(actor: Actor, userId: string) {
  const detail = await getUser(actor, userId);
  if (detail.role.code !== "SALES_EXECUTIVE") {
    throw badRequest("This user is not a Sales Executive.");
  }
  return {
    profileStatus: detail.profileStatus,
    profile: detail.profile,
  };
}

export async function createUser(actor: Actor, input: CreateUserInput) {
  const canCreateAny = isSuperAdmin(actor) || hasPermission(actor, PERMISSIONS.USER_CREATE);
  const canCreateSupport =
    actor.roleCode === "TEAM_LEAD" &&
    hasPermission(actor, PERMISSIONS.SALES_SUPPORT_CREATE);

  if (!canCreateAny && !canCreateSupport) {
    throw forbidden("You do not have permission to create users");
  }

  let teamId = input.teamId ?? null;

  if (!canCreateAny) {
    if (input.roleCode !== "SALES_SUPPORT_EXECUTIVE") {
      throw forbidden(
        "Team Leads may only create Sales Support Executive accounts",
      );
    }
    const teamIds = await getActiveTeamIds(prisma, actor.id);
    if (teamIds.length === 0) {
      throw badRequest("You must lead a team to create Sales Support");
    }
    if (!teamId) {
      teamId = teamIds[0]!;
    } else if (!teamIds.includes(teamId)) {
      throw forbidden(
        "You can only add Sales Support Executives to teams you lead",
      );
    }
  }

  await assertEmailAvailable(input.email);
  const role = await resolveRole(input.roleCode);

  if (teamId) {
    await assertTeamActive(teamId);
  }

  if (input.roleCode === "SUPER_ADMIN") {
    throw badRequest(
      "Super Admin accounts cannot be created from user create",
    );
  }
  if (input.roleCode === "SALES_EXECUTIVE") {
    throw badRequest(
      "Sales Executives must be created with a sales profile. Use the Sales Executive create endpoint.",
    );
  }

  const passwordHash = await hashPassword(input.password);

  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: {
        email: input.email,
        firstName: input.firstName,
        lastName: input.lastName,
        passwordHash,
        roleId: role.id,
        isActive: input.isActive,
      },
      select: userPublicSelect,
    });

    if (teamId) {
      await ensureTeamMembership(
        tx,
        actor.id,
        created.id,
        teamId,
        membershipRoleFor(input.roleCode),
      );
    }

    await writeAuditLog(
      {
        actorId: actor.id,
        action: AUDIT_ACTIONS.USER_CREATED,
        entityType: "User",
        entityId: created.id,
        metadata: {
          email: created.email,
          roleCode: created.role.code,
          teamId,
          via: canCreateAny ? "user_create" : "team_lead_sales_support",
        },
      },
      tx,
    );

    return created;
  });

  return getUser(actor, user.id);
}

export async function updateUser(
  actor: Actor,
  userId: string,
  input: UpdateUserInput,
) {
  if (!isSuperAdmin(actor)) {
    throw forbidden("Only Super Admin can update users");
  }

  const existing = await prisma.user.findFirst({
    where: { id: userId, deletedAt: null },
    select: { id: true, email: true },
  });
  if (!existing) throw notFound("User not found");

  if (input.email && input.email !== existing.email) {
    await assertEmailAvailable(input.email, userId);
  }

  const updated = await prisma.$transaction(async (tx) => {
    const user = await tx.user.update({
      where: { id: userId },
      data: {
        firstName: input.firstName,
        lastName: input.lastName,
        email: input.email,
      },
      select: userPublicSelect,
    });

    await writeAuditLog(
      {
        actorId: actor.id,
        action: AUDIT_ACTIONS.USER_UPDATED,
        entityType: "User",
        entityId: user.id,
        metadata: {
          fields: Object.keys(input),
          emailChanged: Boolean(input.email && input.email !== existing.email),
        },
      },
      tx,
    );

    return user;
  });

  return getUser(actor, updated.id);
}

export async function setUserPassword(
  actor: Actor,
  userId: string,
  input: UpdatePasswordInput,
) {
  if (!isSuperAdmin(actor)) {
    throw forbidden("Only Super Admin can reset member passwords");
  }

  const existing = await prisma.user.findFirst({
    where: { id: userId, deletedAt: null },
    select: {
      id: true,
      email: true,
      firstName: true,
      lastName: true,
      isActive: true,
    },
  });
  if (!existing) throw notFound("User not found");
  if (!existing.isActive) {
    throw badRequest(
      "This account is deactivated. Activate it before setting a new password.",
    );
  }

  const passwordHash = await hashPassword(input.password);

  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: userId },
      data: { passwordHash },
    });

    await revokeRefreshTokens(userId, tx);

    await writeAuditLog(
      {
        actorId: actor.id,
        action: AUDIT_ACTIONS.USER_PASSWORD_RESET,
        entityType: "User",
        entityId: userId,
        metadata: {
          email: existing.email,
          resetByAdmin: true,
          sessionsRevoked: true,
        },
      },
      tx,
    );
  });

  return getUser(actor, userId);
}

export async function changeUserStatus(
  actor: Actor,
  userId: string,
  input: UpdateStatusInput,
) {
  if (!isSuperAdmin(actor)) {
    throw forbidden("Only Super Admin can change user status");
  }
  if (actor.id === userId) {
    throw badRequest("You cannot change your own account status.");
  }

  const existing = await prisma.user.findFirst({
    where: { id: userId, deletedAt: null },
    select: { id: true, isActive: true, email: true },
  });
  if (!existing) throw notFound("User not found");
  if (existing.isActive === input.isActive) {
    return getUser(actor, userId);
  }

  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: userId },
      data: { isActive: input.isActive },
    });

    if (!input.isActive) {
      await revokeRefreshTokens(userId, tx);
    }

    await writeAuditLog(
      {
        actorId: actor.id,
        action: input.isActive
          ? AUDIT_ACTIONS.USER_ACTIVATED
          : AUDIT_ACTIONS.USER_DEACTIVATED,
        entityType: "User",
        entityId: userId,
        metadata: { email: existing.email, isActive: input.isActive },
      },
      tx,
    );
  });

  return getUser(actor, userId);
}

async function assertRoleChangeAllowed(
  userId: string,
  fromRole: RoleCode,
  toRole: RoleCode,
) {
  if (fromRole === toRole) return;

  if (fromRole === "SALES_EXECUTIVE") {
    const activeAssignment = await prisma.commandoAssignment.findFirst({
      where: {
        status: "ACTIVE",
        profile: { userId },
      },
      select: { id: true },
    });
    if (activeAssignment) {
      throw conflict(
        "This user has an active Sales Executive assignment. Resolve the active assignment before changing their role.",
      );
    }

    const profile = await prisma.salesExecutiveProfile.findFirst({
      where: { userId, archivedAt: null },
      select: { id: true },
    });
    if (profile) {
      throw conflict(
        "This user has a Sales Executive profile. Archive or resolve the profile before changing their role.",
      );
    }
  }

  if (fromRole === "COMMANDO_EXECUTIVE") {
    const active = await prisma.commandoAssignment.findFirst({
      where: { commandoUserId: userId, status: "ACTIVE" },
      select: { id: true },
    });
    if (active) {
      throw conflict(
        "This user has an active Commando assignment. End the assignment before changing their role.",
      );
    }
  }

  if (fromRole === "TEAM_LEAD") {
    const active = await prisma.commandoAssignment.findFirst({
      where: { teamLeadUserId: userId, status: "ACTIVE" },
      select: { id: true },
    });
    if (active) {
      throw conflict(
        "This user is the Team Lead on an active assignment. Resolve the assignment before changing their role.",
      );
    }
  }

  if (fromRole === "SALES_SUPPORT_EXECUTIVE") {
    const active = await prisma.salesSupportLink.findFirst({
      where: {
        salesSupportUserId: userId,
        isActive: true,
        endedAt: null,
      },
      select: { id: true },
    });
    if (active) {
      throw conflict(
        "This user has an active Sales Support link. End the support link before changing their role.",
      );
    }
  }
}

export async function changeUserRole(
  actor: Actor,
  userId: string,
  input: UpdateRoleInput,
) {
  if (!isSuperAdmin(actor)) {
    throw forbidden("Only Super Admin can change user roles");
  }
  if (actor.id === userId) {
    throw badRequest("You cannot change your own role.");
  }

  const existing = await prisma.user.findFirst({
    where: { id: userId, deletedAt: null },
    include: { role: true },
  });
  if (!existing) throw notFound("User not found");

  if (
    existing.role.code !== input.roleCode &&
    isDesignationRole(existing.role.code) &&
    isDesignationRole(input.roleCode)
  ) {
    return changeDesignation(actor, userId, { roleCode: input.roleCode });
  }

  await assertRoleChangeAllowed(
    userId,
    existing.role.code,
    input.roleCode,
  );

  if (existing.role.code === input.roleCode) {
    return getUser(actor, userId);
  }

  const nextRole = await resolveRole(input.roleCode);

  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: userId },
      data: { roleId: nextRole.id },
    });

    await revokeRefreshTokens(userId, tx);

    await writeAuditLog(
      {
        actorId: actor.id,
        action: AUDIT_ACTIONS.USER_ROLE_CHANGED,
        entityType: "User",
        entityId: userId,
        metadata: {
          fromRole: existing.role.code,
          toRole: input.roleCode,
        },
      },
      tx,
    );
  });

  return getUser(actor, userId);
}

export type DesignationBlocker =
  | {
      code: "COMMANDO_INTERVENTION";
      message: string;
      commando: { id: string; firstName: string; lastName: string };
      startedAt: Date;
    }
  | { code: "SUPPORT_LINKS"; message: string; count: number };

async function findDesignationBlocker(
  userId: string,
  fromRole: DesignationRole,
  profileId: string | null,
): Promise<DesignationBlocker | null> {
  if (fromRole === "SALES_EXECUTIVE" && profileId) {
    const activeAssignment = await prisma.commandoAssignment.findFirst({
      where: { salesExecutiveProfileId: profileId, status: "ACTIVE" },
      orderBy: { startedAt: "desc" },
      select: {
        startedAt: true,
        commando: { select: { id: true, firstName: true, lastName: true } },
      },
    });
    if (activeAssignment) {
      return {
        code: "COMMANDO_INTERVENTION",
        message:
          "This Sales Executive is under an active Commando intervention. Their designation can be changed once the intervention ends.",
        commando: activeAssignment.commando,
        startedAt: activeAssignment.startedAt,
      };
    }

    const count = await prisma.salesSupportLink.count({
      where: {
        salesExecutiveProfileId: profileId,
        isActive: true,
        endedAt: null,
      },
    });
    if (count > 0) {
      return {
        code: "SUPPORT_LINKS",
        count,
        message: `This Sales Executive still has ${count} active Sales Support link${count === 1 ? "" : "s"}. End the support link${count === 1 ? "" : "s"} before changing their designation.`,
      };
    }
  }

  if (fromRole === "SALES_SUPPORT_EXECUTIVE") {
    const count = await prisma.salesSupportLink.count({
      where: { salesSupportUserId: userId, isActive: true, endedAt: null },
    });
    if (count > 0) {
      return {
        code: "SUPPORT_LINKS",
        count,
        message: `This Sales Support Executive is still linked to ${count} Sales Executive${count === 1 ? "" : "s"}. End the support link${count === 1 ? "" : "s"} before changing their designation.`,
      };
    }
  }

  return null;
}

async function loadDesignationSubject(actor: Actor, userId: string) {
  if (!isSuperAdmin(actor) && actor.roleCode !== "TEAM_LEAD") {
    throw forbidden(
      "Only Super Admin or Team Lead can change an employee's designation",
    );
  }
  if (actor.id === userId) {
    throw badRequest("You cannot change your own designation.");
  }

  const existing = await prisma.user.findFirst({
    where: { id: userId, deletedAt: null },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      role: { select: { code: true } },
      teamMemberships: {
        where: { isActive: true, endedAt: null },
        orderBy: { startedAt: "desc" },
        select: { id: true, teamId: true, roleInTeam: true },
      },
      salesExecutiveProfile: {
        select: { id: true, teamId: true, archivedAt: true },
      },
    },
  });
  if (!existing) throw notFound("User not found");

  const fromRole = existing.role.code;
  if (!isDesignationRole(fromRole)) {
    throw badRequest(
      "Designation can only be changed between Sales Executive and Sales Support Executive.",
    );
  }

  if (actor.roleCode === "TEAM_LEAD") {
    const actorTeamIds = await getActiveTeamIds(prisma, actor.id);
    const inScope = existing.teamMemberships.some((m) =>
      actorTeamIds.includes(m.teamId),
    );
    if (!inScope) {
      throw forbidden(
        "You can only change the designation of employees on teams you lead",
      );
    }
  }

  return { existing, fromRole };
}

export async function getDesignationEligibility(actor: Actor, userId: string) {
  const { existing, fromRole } = await loadDesignationSubject(actor, userId);
  const blocker = await findDesignationBlocker(
    userId,
    fromRole,
    existing.salesExecutiveProfile?.id ?? null,
  );
  return { currentRole: fromRole, canChange: !blocker, blocker };
}

/**
 * Switch an employee between Sales Executive and Sales Support Executive.
 * Only the role, the team-membership role, and the profile's archived flag
 * change; every historical record stays attached to the same user/profile.
 * Switching back to Sales Executive restores the original profile.
 */
export async function changeDesignation(
  actor: Actor,
  userId: string,
  input: UpdateDesignationInput,
) {
  const { existing, fromRole } = await loadDesignationSubject(actor, userId);

  if (fromRole === input.roleCode) {
    return getUser(actor, userId);
  }

  const profile = existing.salesExecutiveProfile;
  const blocker = await findDesignationBlocker(
    userId,
    fromRole,
    profile?.id ?? null,
  );
  if (blocker) throw conflict(blocker.message);

  const memberTeamIds = existing.teamMemberships.map((m) => m.teamId);
  const primaryTeamId = memberTeamIds[0] ?? null;
  if (input.roleCode === "SALES_EXECUTIVE" && !profile && !primaryTeamId) {
    throw badRequest(
      "Add this employee to a team before making them a Sales Executive.",
    );
  }

  const nextRole = await resolveRole(input.roleCode);
  const nextMembershipRole = membershipRoleFor(input.roleCode);
  const designationMembershipIds = existing.teamMemberships
    .filter(
      (m) =>
        m.roleInTeam === "SALES_EXECUTIVE" ||
        m.roleInTeam === "SALES_SUPPORT_EXECUTIVE",
    )
    .map((m) => m.id);

  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: userId },
      data: { roleId: nextRole.id },
    });

    if (designationMembershipIds.length > 0) {
      await tx.teamMembership.updateMany({
        where: { id: { in: designationMembershipIds } },
        data: { roleInTeam: nextMembershipRole },
      });
    }

    let profileId = profile?.id ?? null;

    if (input.roleCode === "SALES_SUPPORT_EXECUTIVE") {
      if (profile && !profile.archivedAt) {
        const archivedAt = new Date();
        await tx.salesExecutiveProfile.update({
          where: { id: profile.id },
          data: { archivedAt },
        });
        await writeAuditLog(
          {
            actorId: actor.id,
            action: AUDIT_ACTIONS.PROFILE_UPDATED,
            entityType: "SalesExecutiveProfile",
            entityId: profile.id,
            metadata: {
              archivedAt: archivedAt.toISOString(),
              reason: "designation_change",
            },
          },
          tx,
        );
      }
    } else if (profile) {
      const teamId =
        primaryTeamId && !memberTeamIds.includes(profile.teamId)
          ? primaryTeamId
          : profile.teamId;
      if (profile.archivedAt || teamId !== profile.teamId) {
        await tx.salesExecutiveProfile.update({
          where: { id: profile.id },
          data: { archivedAt: null, teamId },
        });
        await writeAuditLog(
          {
            actorId: actor.id,
            action: AUDIT_ACTIONS.PROFILE_UPDATED,
            entityType: "SalesExecutiveProfile",
            entityId: profile.id,
            metadata: {
              archivedAt: null,
              ...(teamId !== profile.teamId
                ? { fromTeamId: profile.teamId, toTeamId: teamId }
                : {}),
              reason: "designation_change",
            },
          },
          tx,
        );
      }
    } else {
      const created = await tx.salesExecutiveProfile.create({
        data: {
          userId,
          teamId: primaryTeamId!,
          displayName: `${existing.firstName} ${existing.lastName}`.trim(),
        },
      });
      profileId = created.id;
      await writeAuditLog(
        {
          actorId: actor.id,
          action: AUDIT_ACTIONS.SALES_EXECUTIVE_PROFILE_CREATED,
          entityType: "SalesExecutiveProfile",
          entityId: created.id,
          metadata: {
            userId,
            teamId: created.teamId,
            displayName: created.displayName,
            via: "designation_change",
          },
        },
        tx,
      );
    }

    await revokeRefreshTokens(userId, tx);

    await writeAuditLog(
      {
        actorId: actor.id,
        action: AUDIT_ACTIONS.USER_ROLE_CHANGED,
        entityType: "User",
        entityId: userId,
        metadata: {
          fromRole,
          toRole: input.roleCode,
          via: "designation_change",
          profileId,
          membershipIds: designationMembershipIds,
        },
      },
      tx,
    );
  });

  return getUser(actor, userId);
}

/**
 * Transactional Sales Executive onboarding:
 * User (SALES_EXECUTIVE) → TeamMembership → SalesExecutiveProfile
 */
export async function createSalesExecutive(
  actor: Actor,
  input: CreateSalesExecutiveInput,
) {
  if (!isSuperAdmin(actor) && actor.roleCode !== "TEAM_LEAD") {
    throw forbidden("Only Super Admin or Team Lead can create Sales Executives");
  }

  if (actor.roleCode === "TEAM_LEAD") {
    const teamIds = await getActiveTeamIds(prisma, actor.id);
    if (!teamIds.includes(input.teamId)) {
      throw forbidden(
        "You can only onboard Sales Executives onto teams you lead",
      );
    }
  }

  const existing = await prisma.user.findFirst({
    where: { email: input.email, deletedAt: null },
    include: {
      role: true,
      salesExecutiveProfile: true,
    },
  });

  if (existing) {
    if (existing.role.code === "SALES_EXECUTIVE") {
      if (existing.salesExecutiveProfile) {
        throw conflict(
          "This user already has a Sales Executive profile. Open the existing profile instead.",
        );
      }
      throw conflict(
        "A Sales Executive account with this email already exists. Create a profile for that user from Profiles, or use a different email.",
      );
    }
    throw conflict(
      "An account with this email already exists with a different role. Use role management if an authorized role change is required.",
    );
  }

  const team = await assertTeamActive(input.teamId);
  const role = await resolveRole("SALES_EXECUTIVE");
  const passwordHash = await hashPassword(input.password);

  try {
    const result = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: input.email,
          firstName: input.firstName,
          lastName: input.lastName,
          passwordHash,
          roleId: role.id,
          isActive: input.isActive,
        },
        select: userPublicSelect,
      });

      await ensureTeamMembership(
        tx,
        actor.id,
        user.id,
        team.id,
        "SALES_EXECUTIVE",
      );

      const profile = await tx.salesExecutiveProfile.create({
        data: {
          userId: user.id,
          teamId: team.id,
          displayName: input.displayName,
          employeeCode: input.employeeCode ?? null,
        },
        include: {
          team: { select: { id: true, name: true } },
        },
      });

      await writeAuditLog(
        {
          actorId: actor.id,
          action: AUDIT_ACTIONS.USER_CREATED,
          entityType: "User",
          entityId: user.id,
          metadata: {
            email: user.email,
            roleCode: "SALES_EXECUTIVE",
            via: "sales_executive_onboarding",
          },
        },
        tx,
      );

      await writeAuditLog(
        {
          actorId: actor.id,
          action: AUDIT_ACTIONS.SALES_EXECUTIVE_PROFILE_CREATED,
          entityType: "SalesExecutiveProfile",
          entityId: profile.id,
          metadata: {
            userId: user.id,
            teamId: team.id,
            displayName: profile.displayName,
          },
        },
        tx,
      );

      await writeAuditLog(
        {
          actorId: actor.id,
          action: AUDIT_ACTIONS.SALES_EXECUTIVE_CREATED,
          entityType: "User",
          entityId: user.id,
          metadata: {
            profileId: profile.id,
            teamId: team.id,
            displayName: profile.displayName,
          },
        },
        tx,
      );

      // Keep PROFILE_CREATED for continuity with existing profile audit trail.
      await writeAuditLog(
        {
          actorId: actor.id,
          action: AUDIT_ACTIONS.PROFILE_CREATED,
          entityType: "SalesExecutiveProfile",
          entityId: profile.id,
          metadata: { via: "sales_executive_onboarding" },
        },
        tx,
      );

      return { user, profile };
    });

    const detail = await getUser(actor, result.user.id);
    return {
      user: detail,
      profile: {
        id: result.profile.id,
        displayName: result.profile.displayName,
        employeeCode: result.profile.employeeCode,
        team: result.profile.team,
      },
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: string }).code === "P2002"
    ) {
      throw conflict("An account with this email already exists.");
    }
    throw badRequest(
      "Unable to create the Sales Executive. No changes were saved.",
    );
  }
}
