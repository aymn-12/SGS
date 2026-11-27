/**
 * دوال مساعدة لعزل بيانات المؤسسات/الكليات (SaaS Multi-Tenancy)
 * - SUPER_ADMIN: يرى كل المؤسسات أو يفلتر بمؤسسة محددة عبر query/body
 * - ADMIN / COORDINATOR / DOCTOR: مقيّدون بمؤسستهم (req.user.organization) عند وجودها
 */
export const isSuperAdmin = (user) => user?.role === 'SUPER_ADMIN';

export const getOrgFilter = (req, field = 'organization') => {
  const user = req?.user;
  if (!user) return {};

  if (isSuperAdmin(user)) {
    const requestedOrg = req.query?.organizationId || req.query?.organization;
    if (requestedOrg && requestedOrg !== 'ALL') {
      return { [field]: requestedOrg };
    }
    return {};
  }

  if (user.organization) {
    return { [field]: user.organization };
  }

  return {};
};

export const resolveTargetOrgId = (req, fallbackOrg = undefined) => {
  if (isSuperAdmin(req?.user)) {
    return req.body?.organization || req.body?.organizationId || fallbackOrg || undefined;
  }
  return req?.user?.organization || fallbackOrg || undefined;
};

export const canAccessOrganization = (req, docOrgId) => {
  if (isSuperAdmin(req?.user)) return true;
  if (!req?.user?.organization) return true;
  if (!docOrgId) return true;
  return String(req.user.organization) === String(docOrgId);
};
