const { prisma } = require('../../config/database');
const { AppError } = require('../../middlewares/errorHandler');
const bcrypt = require('bcryptjs');
const { generateTokenPair } = require('../../utils/jwt');
const emailEmitter = require('../../utils/eventEmitter');
const { sendSurgeonContractIfEligible } = require('../email/contractMailer');
const { buildLocationWhere } = require('./surgeonProfile.dto');

class surgeonProfileService {
  createSlug(value) {
    const baseSlug = value
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-');
    const shortId = Math.floor(10000 + Math.random() * 90000);
    return `${baseSlug}-${shortId}`;
  }
  async createSurgeonProfile(imageUrls, data) {
    const {
      name,
      email,
      password,
      phone,
      regionId,
      provinceId,
      cityId,
      clinicId,
      specialization,
      experience,
      experienceYears,
      language,
      patientApproach,
      bio,
      address,
      availability,
      boardRegistrationNumber,
      governmentIDFrontUrl,
      governmentIDBackUrl,
      certificateUrls,
      avatarUrl,
      education,
      areasExpertise,
      certifications,
      procedures,
    } = data;

    const existingUser = await prisma.user.findUnique({
      where: { email: email.toLowerCase() },
    });

    if (existingUser) {
      throw new AppError('Email already in use', 400);
    }

    const [city, clinic] = await Promise.all([
      prisma.city.findUnique({
        where: { id: cityId },
        include: { province: { include: { region: true } } },
      }),
      prisma.clinic.findUnique({ where: { id: clinicId } }),
    ]);

    if (!city) {
      throw new AppError('Città not found', 404);
    }

    if (city.provinceId !== provinceId) {
      throw new AppError('Città does not belong to selected Provincia', 400);
    }

    if (city.province?.regionId !== regionId) {
      throw new AppError('Provincia does not belong to selected Regione', 400);
    }

    if (!clinic) {
      throw new AppError('Clinic not found', 404);
    }

    if (clinic.cityId && clinic.cityId !== cityId) {
      throw new AppError('Clinic does not belong to selected Città', 400);
    }

    const existingSlug = await prisma.surgeonProfile.findUnique({
      where: { slug: this.createSlug(name) },
    });

    if (existingSlug) {
      throw new AppError('Profile slug already in use', 400);
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const result = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          name,
          email: email.toLowerCase(),
          passwordHash: hashedPassword,
          role: 'SURGEON',
          emailVerified: true,
          avatarUrl: avatarUrl || null,
          phone: phone || null,
        },
      });

      const profile = await tx.surgeonProfile.create({
        data: {
          userId: user.id,
          clinicId,
          cityId,
          name,
          slug: this.createSlug(name),
          specialization,
          experience: `${experienceYears} years of experience`,
          experienceYears: parseInt(experienceYears, 10),
          language,
          patientApproach,
          bio: bio || null,
          address: address || null,
          availability: availability || null,
          boardRegistrationNumber: boardRegistrationNumber || null,
          governmentIDFrontUrl: governmentIDFrontUrl || null,
          governmentIDBackUrl: governmentIDBackUrl || null,
          certificateUrls: certificateUrls || null,
          education: education || [],
          areasExpertise: areasExpertise || [],
          certifications: certifications || [],
          procedures: procedures || null,
          isVerified: false,
          surgeonPhotos: {
            create: (imageUrls || []).map((url, index) => ({
              url: url,
              order: index,
            })),
          },
        },
      });
      const tokens = generateTokenPair(user);
      return {
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
        },
        profile: {
          id: profile.id,
          slug: profile.slug,
          regionId: city.province?.regionId || null,
          provinceId: city.provinceId,
          cityId: profile.cityId,
          clinicId: profile.clinicId,
          location: {
            citta: city.name,
            provincia: city.province?.name || null,
            regione: city.province?.region?.name || null,
          },
        },
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      };
    });

    emailEmitter.emit('user-registered', {
      id: result.user.id,
      name: result.user.name,
      email: result.user.email,
    });

    return result;
  }

  async getSurgeonProfilesWebsite(filterDTO) {
    const {
      sortBy,
      sortOrder,
      search,
      limit,
      clinic,
      clinicId,
      specialization,
      status = 'APPROVED',
      paymentStatus = 'ACTIVE',
    } = filterDTO;

    const allowedSortFields = new Set([
      'createdAt',
      'updatedAt',
      'name',
      'experienceYears',
      'status',
      'paymentStatus',
    ]);

    const normalizedSortBy = allowedSortFields.has(sortBy)
      ? sortBy
      : 'createdAt';
    const normalizedSortOrder =
      String(sortOrder).toLowerCase() === 'asc' ? 'asc' : 'desc';

    const offset = filterDTO.getOffset();
    const whereCondition = [];

    // 1. Filter: Text search across Name and Address
    if (search) {
      whereCondition.push({
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { address: { contains: search, mode: 'insensitive' } },
        ],
      });
    }

    // 2. Filter: Specialization
    if (specialization) {
      whereCondition.push({ specialization: specialization });
    }

    // 3. Filter: Clinic via unique slug reference matching
    if (clinic) {
      whereCondition.push({ clinic: { slug: clinic } });
    }

    if (clinicId) {
      whereCondition.push({ clinicId });
    }

    // 4. Filter: Regione > Provincia > Città
    const locationWhere = buildLocationWhere(filterDTO);
    if (locationWhere) {
      whereCondition.push(locationWhere);
    }

    // 5. Filter: Payment Status
    if (paymentStatus) {
      whereCondition.push({ paymentStatus: paymentStatus });
    }

    // 6. Filter: Lifecycle Surgeon Status
    if (status) {
      whereCondition.push({ status: status });
    }

    const finalWhere = whereCondition.length > 0 ? { AND: whereCondition } : {};

    const [profiles, total] = await Promise.all([
      prisma.surgeonProfile.findMany({
        where: finalWhere,
        include: {
          city: {
            select: {
              id: true,
              name: true,
              slug: true,
              province: {
                select: {
                  id: true,
                  name: true,
                  slug: true,
                  region: {
                    select: { id: true, name: true, slug: true },
                  },
                },
              },
            },
          },
          clinic: {
            select: { id: true, name: true },
          },
          surgeonPhotos: {
            orderBy: { order: 'asc' },
            take: 1,
          },
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              avatarUrl: true,
            },
          },
          currentSubscription: {
            include: {
              tier: true,
            },
          },
        },
        orderBy: [
          {
            [normalizedSortBy]: normalizedSortOrder,
          },
          {
            currentSubscription: {
              tier: {
                price: 'desc',
              },
            },
          },
        ],
        skip: offset,
        take: limit,
      }),
      prisma.surgeonProfile.count({ where: finalWhere }),
    ]);

    const normalizedProfiles = profiles.map((profile) => {
      return {
        id: profile.id,
        name: profile.name,
        slug: profile.slug,
        email: profile.user?.email || null,
        specialization: profile.specialization,
        experienceYears: profile.experienceYears,
        language: profile.language,

        city: profile.city?.name || null,
        province: profile.city?.province?.name || null,
        region: profile.city?.province?.region?.name || null,
        cityId: profile.city?.id || null,
        provinceId: profile.city?.province?.id || null,
        regionId: profile.city?.province?.region?.id || null,
        clinic: profile.clinic?.name || null,
        availability: profile.availability || null,
        address: profile.address || null,
        bio: profile.bio || null,
        isVerified: profile.isVerified,
        ratings: profile.ratings || 0,
        totalReviews: profile.totalReviews || 0,
        status: profile.status,
        paymentStatus: profile.paymentStatus,
        thumbnailImage: profile.user.avatarUrl
          ? profile.user.avatarUrl
          : profile.surgeonPhotos?.[0]?.url || null,
        verifiedBadge: profile.currentSubscription?.tier?.verifiedBadge || false,
        subscriptionTierName: profile.currentSubscription?.tier?.name || null,
      };
    });

    return {
      data: normalizedProfiles,
      pagination: {
        currentPage: filterDTO.page,
        itemsPerPage: filterDTO.limit,
        totalItems: total,
        totalPages: Math.ceil(total / filterDTO.limit),
        hasNextPage: filterDTO.page < Math.ceil(total / filterDTO.limit),
        hasPreviousPage: filterDTO.page > 1,
      },
    };
  }

  async searchSurgeonsByName(filterDTO = {}) {
    const {
      search: searchString,
      specialization,
      clinicId,
      limit = 10,
      status = 'APPROVED',
      paymentStatus = 'ACTIVE',
    } = filterDTO;

    const queryLimit = parseInt(limit, 10) || 10;
    const whereCondition = [];

    if (searchString && String(searchString).trim() !== '') {
      const cleanSearch = String(searchString).trim();
      whereCondition.push({
        OR: [
          { name: { contains: cleanSearch, mode: 'insensitive' } },
          { specialization: { contains: cleanSearch, mode: 'insensitive' } },
          {
            city: { name: { contains: cleanSearch, mode: 'insensitive' } },
          },
          {
            city: {
              province: {
                name: { contains: cleanSearch, mode: 'insensitive' },
              },
            },
          },
          {
            city: {
              province: {
                region: {
                  name: { contains: cleanSearch, mode: 'insensitive' },
                },
              },
            },
          },
        ],
      });
    }

    const locationWhere = buildLocationWhere(filterDTO);
    if (locationWhere) {
      whereCondition.push(locationWhere);
    }

    if (specialization && String(specialization).trim() !== '') {
      whereCondition.push({
        specialization: { contains: String(specialization).trim(), mode: 'insensitive' },
      });
    }

    if (clinicId) {
      whereCondition.push({ clinicId });
    }

    if (status) {
      whereCondition.push({ status });
    }

    if (paymentStatus) {
      whereCondition.push({ paymentStatus });
    }

    const finalWhere = whereCondition.length > 0 ? { AND: whereCondition } : {};

    const result = await prisma.surgeonProfile.findMany({
      where: finalWhere,
      take: queryLimit,
      select: {
        id: true,
        name: true,
        slug: true,
        specialization: true,
        status: true,
        paymentStatus: true,
        city: {
          select: {
            id: true,
            name: true,
            slug: true,
            province: {
              select: {
                id: true,
                name: true,
                slug: true,
                region: {
                  select: { id: true, name: true, slug: true },
                },
              },
            },
          },
        },
        clinic: {
          select: { id: true, name: true, slug: true },
        },
        currentSubscription: {
          select: {
            tier: {
              select: {
                name: true,
                price: true,
              },
            },
          },
        },
      },
      orderBy: [
        {
          currentSubscription: {
            tier: {
              price: 'desc',
            },
          },
        },
      ],
    });

    return result.map((profile) => ({
      id: profile.id,
      name: profile.name,
      slug: profile.slug,
      specialization: profile.specialization,
      status: profile.status,
      paymentStatus: profile.paymentStatus,
      cityId: profile.city?.id || null,
      provinceId: profile.city?.province?.id || null,
      regionId: profile.city?.province?.region?.id || null,
      citta: profile.city?.name || null,
      provincia: profile.city?.province?.name || null,
      regione: profile.city?.province?.region?.name || null,
      locationLabel: [
        profile.city?.province?.region?.name,
        profile.city?.province?.name,
        profile.city?.name,
      ]
        .filter(Boolean)
        .join(' › '),
      clinic: profile.clinic || null,
    }));
  }

  async getPublicSpecializations(search, limit = 100) {
    const SPECIALIZATIONS = [
      'Cardiochirurgia',
      'Neurochirurgia',
      'Ortopedia',
      'Chirurgia Plastica',
      'Chirurgia Generale',
      'Chirurgia Vascolare',
      'Urologia',
      'Ginecologia',
      'Oftalmologia',
      'Otorinolaringoiatria',
    ];

    const query = search ? String(search).trim().toLowerCase() : '';
    const filtered = query
      ? SPECIALIZATIONS.filter((item) => item.toLowerCase().includes(query))
      : SPECIALIZATIONS;

    const take = parseInt(limit, 10) || 100;
    return filtered.slice(0, take);
  }

  async getSurgeonProfilesAdmin(filterDTO) {
    const {
      sortBy,
      sortOrder,
      search,
      limit,
      paymentStatus,
      clinic,
      clinicId,
      specialization,
      status,
    } = filterDTO;

    const offset = filterDTO.getOffset();
    const whereCondition = [];

    if (search) {
      whereCondition.push({
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { address: { contains: search, mode: 'insensitive' } },
        ],
      });
    }

    if (specialization) {
      whereCondition.push({ specialization: specialization });
    }

    if (clinic) {
      whereCondition.push({ clinic: { slug: clinic } });
    }

    if (clinicId) {
      whereCondition.push({ clinicId });
    }

    const locationWhere = buildLocationWhere(filterDTO);
    if (locationWhere) {
      whereCondition.push(locationWhere);
    }

    if (paymentStatus) {
      whereCondition.push({ paymentStatus: paymentStatus });
    }

    if (status) {
      whereCondition.push({ status: status });
    }

    const finalWhere = whereCondition.length > 0 ? { AND: whereCondition } : {};

    const [profiles, total] = await Promise.all([
      prisma.surgeonProfile.findMany({
        where: finalWhere,
        include: {
          city: {
            select: {
              id: true,
              name: true,
              slug: true,
              province: {
                select: {
                  id: true,
                  name: true,
                  slug: true,
                  region: {
                    select: { id: true, name: true, slug: true },
                  },
                },
              },
            },
          },
          clinic: {
            select: { id: true, name: true },
          },
          surgeonPhotos: {
            orderBy: { order: 'asc' },
            take: 1,
          },
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              avatarUrl: true,
            },
          },
          currentSubscription: {
            include: {
              tier: true,
            },
          },
        },
        orderBy: { [sortBy]: sortOrder },
        skip: offset,
        take: limit,
      }),
      prisma.surgeonProfile.count({ where: finalWhere }),
    ]);

    const normalizedProfiles = profiles.map((profile) => {
      return {
        id: profile.id,
        name: profile.name,
        slug: profile.slug,
        email: profile.user?.email || null,
        specialization: profile.specialization,
        experienceYears: profile.experienceYears,
        language: profile.language,
        city: profile.city?.name || null,
        province: profile.city?.province?.name || null,
        region: profile.city?.province?.region?.name || null,
        cityId: profile.city?.id || null,
        provinceId: profile.city?.province?.id || null,
        regionId: profile.city?.province?.region?.id || null,
        clinic: profile.clinic?.name || null,
        availability: profile.availability || null,
        address: profile.address || null,
        bio: profile.bio || null,
        isVerified: profile.isVerified,
        status: profile.status,
        joinedAt: profile.createdAt,
        subscriptionPlan: profile.currentSubscription?.tier.name || null,
        subscriptionDate: profile.currentSubscription?.startDate || null,
        subscriptionEndDate: profile.currentSubscription?.endDate || null,
        paymentStatus: profile.paymentStatus,
        thumbnailImage: profile.user.avatarUrl
          ? profile.user.avatarUrl
          : profile.surgeonPhotos?.[0]?.url || null,
      };
    });

    return {
      data: normalizedProfiles,
      pagination: {
        currentPage: filterDTO.page,
        itemsPerPage: filterDTO.limit,
        totalItems: total,
        totalPages: Math.ceil(total / filterDTO.limit),
        hasNextPage: filterDTO.page < Math.ceil(total / filterDTO.limit),
        hasPreviousPage: filterDTO.page > 1,
      },
    };
  }

  async getProfileById(id) {
    const profile = await prisma.surgeonProfile.findUnique({
      where: { id },
      include: {
        city: {
          include: {
            province: {
              include: { region: true },
            },
          },
        },
        clinic: true,
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            avatarUrl: true,
          },
        },
        surgeonPhotos: {
          orderBy: { order: 'asc' },
        },
        currentSubscription: {
          include: { tier: true },
        },
        reviews: {
          take: 10,
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!profile) {
      throw new AppError('Surgeon profile not found', 404);
    }

    return profile;
  }

  async getProfileByMy(userId) {
    const profile = await prisma.surgeonProfile.findUnique({
      where: { userId },
      include: {
        city: {
          include: {
            province: {
              include: { region: true },
            },
          },
        },
        clinic: true,
        user: { 
          select: {
            id: true,
            name: true,
            email: true,
            avatarUrl: true,
            phone: true,
          },
        },
        surgeonPhotos: {
          orderBy: { order: 'asc' },
        },
        currentSubscription: {
          include: {
            tier: true,
          },
        },
      },
    });

    if (!profile) {
      throw new AppError('My profile not found', 404);
    }

    return profile;
  }

  async getProfileBySlug(slug) {
    const profile = await prisma.surgeonProfile.findUnique({
      where: { slug },
      include: {
        city: true,
        clinic: true,
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            avatarUrl: true,
          },
        },
        surgeonPhotos: {
          orderBy: { order: 'asc' },
        },
      },
    });

    if (!profile) {
      throw new AppError('Vendor profile not found', 404);
    }

    return profile;
  }

  async updateSurgeonProfile(id, fileUrls, data) {
    const existingProfile = await prisma.surgeonProfile.findUnique({
      where: { id },
      select: { userId: true },
    });

    if (!existingProfile) {
      throw new Error('Surgeon profile not found');
    }

    const dtoData = { ...data };
    const userData = {};

    if (dtoData.regionId || dtoData.provinceId || dtoData.cityId) {
      const targetCityId = dtoData.cityId || (await prisma.surgeonProfile.findUnique({
        where: { id },
        select: { cityId: true },
      }))?.cityId;

      if (!targetCityId) {
        throw new AppError('Città is required for location update', 400);
      }

      const city = await prisma.city.findUnique({
        where: { id: targetCityId },
        include: {
          province: true,
        },
      });

      if (!city) {
        throw new AppError('Città not found', 404);
      }

      if (dtoData.provinceId && city.provinceId !== dtoData.provinceId) {
        throw new AppError('Città does not belong to selected Provincia', 400);
      }

      if (dtoData.regionId && city.province?.regionId !== dtoData.regionId) {
        throw new AppError('Provincia does not belong to selected Regione', 400);
      }
    }

    if (dtoData.name !== undefined) {
      userData.name = dtoData.name;
    }

    if (dtoData.email !== undefined) {
      userData.email = dtoData.email.toLowerCase();
      delete dtoData.email;
    }

    if (fileUrls.avatarUrl !== undefined && fileUrls.avatarUrl !== null) {
      userData.avatarUrl = fileUrls.avatarUrl;
    }

    if (fileUrls.governmentIDFrontUrl)
      dtoData.governmentIDFrontUrl = fileUrls.governmentIDFrontUrl;
    if (fileUrls.governmentIDBackUrl)
      dtoData.governmentIDBackUrl = fileUrls.governmentIDBackUrl;
    if (fileUrls.certificateUrls)
      dtoData.certificateUrls = fileUrls.certificateUrls;

    let deleteImageIds = dtoData.deleteImageIds;
    if (typeof deleteImageIds === 'string') {
      try {
        deleteImageIds = JSON.parse(deleteImageIds);
      } catch {
        deleteImageIds = [];
      }
    }
    if (!Array.isArray(deleteImageIds)) {
      deleteImageIds = [];
    }
    delete dtoData.deleteImageIds;

    delete dtoData.id;
    delete dtoData.userId;
    delete dtoData.regionId;
    delete dtoData.provinceId;
    delete dtoData.createdAt;
    delete dtoData.updatedAt;

    return await prisma.$transaction(async (tx) => {
      if (Object.keys(userData).length > 0) {
        await tx.user.update({
          where: { id: existingProfile.userId },
          data: userData,
        });
      }

      if (deleteImageIds.length > 0) {
        await tx.surgeonPhotos.deleteMany({
          where: {
            surgeonId: id,
            id: { in: deleteImageIds },
          },
        });
      }

      if (Array.isArray(fileUrls.imageUrls) && fileUrls.imageUrls.length > 0) {
        const lastPhoto = await tx.surgeonPhotos.findFirst({
          where: { surgeonId: id },
          select: { order: true },
          orderBy: { order: 'desc' },
        });

        const startOrder = lastPhoto ? lastPhoto.order + 1 : 0;

        await tx.surgeonPhotos.createMany({
          data: fileUrls.imageUrls.map((url, index) => ({
            surgeonId: id,
            url: url,
            order: startOrder + index,
          })),
        });
      }

      return await tx.surgeonProfile.update({
        where: { id },
        data: dtoData,
        include: {
          city: true,
          clinic: true,
          surgeonPhotos: {
            orderBy: { order: 'asc' },
          },
        },
      });
    });
  }

  async updateVendorStatus(id, data) {
    const profile = await this.getProfileById(id);
    const result = await prisma.surgeonProfile.update({
      where: { id },
      data: { status: data.status, paymentStatus: data.paymentStatus },
    });

    const userData = {
      id: profile.userId,
      name: profile.name,
      email: profile.user?.email || null,
    };

    const statusUpdateDetails = {
      status: data.status,
      reason: data.rejectionReason || null,
    };
    emailEmitter.emit('surgeon-status-changed', {
      userData,
      statusUpdateDetails,
    });

    if (data.status === 'APPROVED') {
      try {
        await sendSurgeonContractIfEligible(id);
      } catch (contractError) {
        console.error('Failed to send surgeon contract after approval:', contractError);
      }
    }

    return result;
  }

  async deleteVendorProfile(id) {
    await this.getProfileById(id);

    await prisma.surgeonProfile.delete({
      where: { id },
    });

    return true;
  }

  async deletePortfolioImage(imageId) {
    const image = await prisma.surgeonPhotos.findUnique({
      where: { id: imageId },
    });

    console.log('Deleting portfolio image with ID:', imageId);

    if (!image) {
      throw new AppError('Portfolio image not found', 404);
    }

    await prisma.surgeonPhotos.delete({
      where: { id: imageId },
    });

    return true;
  }

  async vendorSubscriptionPlanChange(vendorId, newPackageId) {
    const vendorProfile = await this.getVendorProfileById(vendorId);
    const currentSubscription = await prisma.vendorSubscription.findUnique({
      where: { id: vendorProfile.currentSubscriptionId },
      include: {
        vendor: {
          select: {
            stripeCustomerId: true,
            user: {
              select: {
                email: true,
                name: true,
              },
            },
          },
        },
      },
    });

    if (!currentSubscription) {
      throw new AppError('Current subscription not found', 404);
    }
    const newPlan = await prisma.subscriptionPlan.findUnique({
      where: { id: newPackageId },
    });

    if (!newPlan) {
      throw new AppError('New subscription plan not found', 404);
    }

    if (currentSubscription.planId === newPackageId) {
      throw new AppError('Already subscribed to this plan', 400);
    }

    if (Number(newPlan.priceMonthly) > 0) {
      return await this.paymentService.createSubscriptionUpdateSession({
        vendorId,
        currentSubscription,
        newPlan,
      });
    } else {
      const startsAt = new Date();
      const endsAt = new Date();
      endsAt.setDate(startsAt.getDate() + 30);

      await prisma.$transaction(async (tx) => {
        await tx.vendorSubscription.update({
          where: { id: currentSubscription.id },
          data: { status: 'INACTIVE' },
        });
        const newSubscription = await tx.vendorSubscription.create({
          data: {
            vendorId,
            planId: newPackageId,
            status: 'ACTIVE',
            startsAt,
            endsAt,
          },
        });
        await tx.vendorProfile.update({
          where: { id: vendorId },
          data: {
            currentSubscriptionId: newSubscription.id,
            stripeCustomerId: null,
          },
        });
      });
    }

    return newPlan;
  }
}

module.exports = surgeonProfileService;
