import { runStoreRead } from '../db/store.js';
import { getBearerToken, sendError } from '../lib/http.js';
import { startRequestPhase } from '../lib/request-diagnostics.js';
import { normalizeText } from '../validation/common.js';
import { verifyAccessToken } from './tokens.js';

const AUTH_USER_SELECT = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  name: true,
  phone: true,
  mustChangePassword: true,
  deletedAt: true,
  createdAt: true,
  updatedAt: true,
};

const AUTH_COMPANY_SELECT = {
  id: true,
  name: true,
  slug: true,
  createdAt: true,
  updatedAt: true,
};

export function hasManagerAccess(value) {
  const role =
    typeof value === 'string'
      ? value
      : value?.activeMembership?.role || value?.role || value?.membership?.role || '';

  return role === 'MANAGER';
}

export function hasEmployeeCabinetAccess(value) {
  const membership =
    typeof value === 'object' && value !== null
      ? value.activeMembership || value.membership || value
      : null;
  return membership?.canAccessEmployeeCabinet !== false;
}

export function hasEmployeeAccess(value) {
  const membership =
    typeof value === 'object' && value !== null
      ? value.activeMembership || value.membership || value
      : null;
  const role = typeof value === 'string' ? value : membership?.role || value?.role || '';

  // Managers receive employee compatibility access separately in requireEmployee.
  return role === 'EMPLOYEE' && hasEmployeeCabinetAccess(value);
}

export function getAccessTokenClaims(request) {
  const token = getBearerToken(request);
  if (!token) return null;
  return verifyAccessToken(token);
}

function getRequestedCompanyId(request) {
  const rawHeader = request.headers['x-company-id'];
  const headerValue = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  return normalizeText(headerValue);
}

async function loadMembershipContext(client, userId, requestedCompanyId = '') {
  const memberships = await client.companyMembership.findMany({
    where: {
      userId,
      status: 'ACTIVE',
      deletedAt: null,
    },
    include: {
      company: { select: AUTH_COMPANY_SELECT },
    },
    orderBy: [
      {
        createdAt: 'asc',
      },
    ],
  });

  if (requestedCompanyId) {
    const requestedMembership = memberships.find(
      membership => membership.companyId === requestedCompanyId
    );

    return {
      memberships,
      activeMembership: requestedMembership || null,
      activeCompany: requestedMembership?.company || null,
      requestedCompanyId,
    };
  }

  const activeMembership = memberships[0] || null;

  return {
    memberships,
    activeMembership,
    activeCompany: activeMembership?.company || null,
    requestedCompanyId: '',
  };
}

export async function getAuthContext(request, response) {
  const endAuth = startRequestPhase(response, 'authMs');
  try {
    return await loadAuthContext(request, response);
  } finally {
    endAuth?.();
  }
}

async function loadAuthContext(request, response) {
  const rawAccessToken = getBearerToken(request);

  if (!rawAccessToken) {
    sendError(response, 401, 'Authorization token is required');
    return null;
  }

  const tokenClaims = verifyAccessToken(rawAccessToken);

  if (!tokenClaims) {
    sendError(response, 401, 'Invalid or expired access token');
    return null;
  }

  return runStoreRead({
    prisma: async client => {
      const session = await client.session.findUnique({
        where: {
          id: tokenClaims.sessionId,
        },
        include: {
          user: { select: AUTH_USER_SELECT },
        },
      });

      if (
        !session ||
        session.userId !== tokenClaims.userId ||
        !session.expiresAt ||
        session.expiresAt.getTime() <= Date.now()
      ) {
        sendError(response, 401, 'Invalid or expired session');
        return null;
      }

      if (!session.user) {
        sendError(response, 401, 'User not found for session');
        return null;
      }

      if (session.user.deletedAt) {
        await client.session.deleteMany({
          where: {
            userId: session.user.id,
          },
        });
        sendError(response, 401, 'Invalid or expired session');
        return null;
      }

      const membershipContext = await loadMembershipContext(
        client,
        session.user.id,
        getRequestedCompanyId(request)
      );

      if (membershipContext.requestedCompanyId && !membershipContext.activeMembership) {
        sendError(response, 403, 'Company access is required');
        return null;
      }

      return {
        user: session.user,
        session,
        tokenClaims,
        memberships: membershipContext.memberships,
        activeMembership: membershipContext.activeMembership,
        activeCompany: membershipContext.activeCompany,
      };
    },
  });
}

export async function requireManager(request, response) {
  const context = await getAuthContext(request, response);
  if (!context) return null;

  if (!hasManagerAccess(context)) {
    sendError(response, 403, 'Manager access is required');
    return null;
  }

  return context;
}

export async function requireEmployee(request, response) {
  const context = await getAuthContext(request, response);
  if (!context) return null;

  if (!hasEmployeeCabinetAccess(context)) {
    sendError(response, 403, 'Employee cabinet access is disabled');
    return null;
  }

  if (!hasEmployeeAccess(context) && !hasManagerAccess(context)) {
    sendError(response, 403, 'Employee access is required');
    return null;
  }

  if (context.activeMembership?.role !== 'MANAGER') return context;

  // Present a compatibility employee context to existing employee services.
  // The persisted membership stays MANAGER and manager permissions remain intact.
  return {
    ...context,
    activeMembership: {
      ...context.activeMembership,
      role: 'EMPLOYEE',
    },
  };
}
