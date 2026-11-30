import { prisma } from '../src/lib/prisma.js';

async function seed() {
  const b = await prisma.beautician.findUnique({
    where: { phone: '+919876543210' },
  });
  if (!b) {
    console.log('Beautician +919876543210 not found');
    return;
  }
  console.log('Found beautician:', b.id, b.businessName);

  // 1. Packages
  const pkgCount = await prisma.servicePackage.count({ where: { beauticianId: b.id } });
  if (pkgCount === 0) {
    console.log('Seeding packages...');
    const pkgs = [
      { name: 'Bridal Makeup', serviceType: 'makeup', pricePaise: 1500000n, durationMinutes: 120, description: 'Complete HD Bridal Base & Eye contouring' },
      { name: 'Reception Makeup', serviceType: 'makeup', pricePaise: 800000n, durationMinutes: 90, description: 'Evening glam with shimmer accents' },
      { name: 'Party Makeup', serviceType: 'makeup', pricePaise: 500000n, durationMinutes: 60, description: 'Subtle fresh daylight base' },
      { name: 'Bridal Hair', serviceType: 'hair', pricePaise: 300000n, durationMinutes: 60, description: 'Traditional South Indian bridal braid or updo' },
      { name: 'Party Hair', serviceType: 'hair', pricePaise: 150000n, durationMinutes: 45, description: 'Curls, waves, or textured half updo' },
      { name: 'Bridal Draping', serviceType: 'bridal', pricePaise: 200000n, durationMinutes: 30, description: 'Kanchipuram silk pleating & box folding' },
      { name: 'Normal Draping', serviceType: 'bridal', pricePaise: 100000n, durationMinutes: 20, description: 'Quick pin & drape' },
    ];
    for (const p of pkgs) {
      await prisma.servicePackage.create({
        data: {
          beauticianId: b.id,
          name: p.name,
          serviceType: p.serviceType as any,
          pricePaise: p.pricePaise,
          durationMinutes: p.durationMinutes,
          description: p.description,
          isActive: true,
        },
      });
    }
    console.log('Packages seeded.');
  }

  // 2. Clients
  const clientCount = await prisma.client.count({ where: { beauticianId: b.id } });
  if (clientCount === 0) {
    console.log('Seeding clients...');
    const initialClients = [
      { name: 'Priya Raghavan', phone: '+919884210233', isVip: true, notes: 'Prefers Mac & Huda beauty foundation' },
      { name: 'Divya Krishnan', phone: '+919003155420', isVip: false, notes: 'Morning Muhurtham temple event' },
      { name: 'Anu Menon', phone: '+919443077812', isVip: true, notes: 'VIP regular customer. Sister wedding.' },
      { name: 'Keerthi Bala', phone: '+918940921764', isVip: false, notes: 'Party makeup for cousin reception' },
      { name: 'Lakshmi Iyer', phone: '+919787840199', isVip: true, notes: 'Traditional Madisar & Poola Jada styling' },
    ];
    for (const c of initialClients) {
      await prisma.client.create({
        data: {
          beauticianId: b.id,
          name: c.name,
          phone: c.phone,
          isVip: c.isVip,
          notes: c.notes,
          isActive: true,
        },
      });
    }
    console.log('Clients seeded.');
  }

  // 3. Bookings
  const bookingCount = await prisma.booking.count({ where: { beauticianId: b.id } });
  if (bookingCount === 0) {
    console.log('Seeding bookings for November 2026...');
    const clients = await prisma.client.findMany({ where: { beauticianId: b.id } });
    const cMap = new Map(clients.map(c => [c.name, c.id]));

    const anuId = cMap.get('Anu Menon') || clients[0].id;
    const priyaId = cMap.get('Priya Raghavan') || clients[0].id;
    const divyaId = cMap.get('Divya Krishnan') || clients[1].id;
    const lakshmiId = cMap.get('Lakshmi Iyer') || clients[2].id;

    // November 2026 bookings
    const bData = [
      {
        clientId: anuId,
        date: new Date('2026-11-24T00:00:00Z'),
        time: new Date('2026-11-24T04:30:00Z'),
        status: 'confirmed' as const,
        venue: 'Residence · Race Course, Coimbatore',
        totalPaise: 2650000n,
        advancePaise: 1000000n,
        balancePaise: 1650000n,
        notes: 'Temple Muhurtham styling. Early morning 5:30 AM arrival.',
        items: [
          { customTitle: 'Bridal Makeup', unitPricePaise: 1800000n, totalPricePaise: 1800000n },
          { customTitle: 'Bridal Hair', unitPricePaise: 450000n, totalPricePaise: 450000n },
          { customTitle: 'Bridal Draping', unitPricePaise: 200000n, totalPricePaise: 200000n },
          { customTitle: 'Travel Charges', unitPricePaise: 200000n, totalPricePaise: 200000n },
        ],
      },
      {
        clientId: priyaId,
        date: new Date('2026-11-26T00:00:00Z'),
        time: new Date('2026-11-26T12:30:00Z'),
        status: 'confirmed' as const,
        venue: 'Gokulam Park, Coimbatore',
        totalPaise: 2200000n,
        advancePaise: 800000n,
        balancePaise: 1400000n,
        notes: 'Reception Glam. Airbrush foundation requested.',
        items: [
          { customTitle: 'Reception Makeup', unitPricePaise: 1500000n, totalPricePaise: 1500000n },
          { customTitle: 'Party Hair', unitPricePaise: 350000n, totalPricePaise: 350000n },
          { customTitle: 'Bridal Draping', unitPricePaise: 200000n, totalPricePaise: 200000n },
          { customTitle: 'Travel Charges', unitPricePaise: 150000n, totalPricePaise: 150000n },
        ],
      },
      {
        clientId: divyaId,
        date: new Date('2026-11-28T00:00:00Z'),
        time: new Date('2026-11-28T10:00:00Z'),
        status: 'confirmed' as const,
        venue: 'Le Meridien, Avinashi Rd',
        totalPaise: 1850000n,
        advancePaise: 500000n,
        balancePaise: 1350000n,
        notes: 'Sangeet Styling for bride + sister',
        items: [
          { customTitle: 'Party Makeup', unitPricePaise: 1000000n, totalPricePaise: 1000000n },
          { customTitle: 'Party Hair', unitPricePaise: 450000n, totalPricePaise: 450000n },
          { customTitle: 'Normal Draping', unitPricePaise: 200000n, totalPricePaise: 200000n },
          { customTitle: 'Travel Charges', unitPricePaise: 200000n, totalPricePaise: 200000n },
        ],
      },
      {
        clientId: lakshmiId,
        date: new Date('2026-11-15T00:00:00Z'),
        time: new Date('2026-11-15T04:00:00Z'),
        status: 'completed' as const,
        venue: 'Shri Hall, RS Puram',
        totalPaise: 2000000n,
        advancePaise: 2000000n,
        balancePaise: 0n,
        notes: 'Engagement ceremony completed and closed.',
        items: [
          { customTitle: 'Bridal Makeup', unitPricePaise: 1500000n, totalPricePaise: 1500000n },
          { customTitle: 'Bridal Hair', unitPricePaise: 300000n, totalPricePaise: 300000n },
          { customTitle: 'Bridal Draping', unitPricePaise: 200000n, totalPricePaise: 200000n },
        ],
      },
    ];

    for (const bItem of bData) {
      await prisma.booking.create({
        data: {
          beauticianId: b.id,
          clientId: bItem.clientId,
          bookingDate: bItem.date,
          startTime: bItem.time,
          status: bItem.status,
          eventLocation: bItem.venue,
          totalAmountPaise: bItem.totalPaise,
          advancePaidPaise: bItem.advancePaise,
          balanceDuePaise: bItem.balancePaise,
          notes: bItem.notes,
          items: {
            create: bItem.items.map(it => ({
              customTitle: it.customTitle,
              quantity: 1,
              unitPricePaise: it.unitPricePaise,
              totalPricePaise: it.totalPricePaise,
            })),
          },
        },
      });
    }
    console.log('Bookings seeded.');
  }

  // 4. Gallery Photos
  const galleryCount = await prisma.galleryPhoto.count({ where: { beauticianId: b.id } });
  if (galleryCount === 0) {
    console.log('Seeding gallery looks...');
    const looks = [
      {
        title: 'Anu — Muhurtham Temple Bride',
        place: 'Race Course, Coimbatore',
        imageUrl: 'https://images.unsplash.com/photo-1594744803329-e58b31de8bf5?auto=format&fit=crop&w=800&q=80',
        extraImages: [
          'https://images.unsplash.com/photo-1583391733956-3750e0ff4e8b?auto=format&fit=crop&w=800&q=80',
          'https://images.unsplash.com/photo-1617627143750-d86bc21e42bb?auto=format&fit=crop&w=800&q=80',
        ],
        caption: 'South Indian Muhurtham Look crafted with flawless HD base, winged kohl, and fresh temple jasmine.',
        postedToInstagram: true,
      },
      {
        title: 'Priya — Royal Reception Glam',
        place: 'Gokulam Park, Coimbatore',
        imageUrl: 'https://images.unsplash.com/photo-1544005313-94ddf0286df2?auto=format&fit=crop&w=800&q=80',
        extraImages: [
          'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=800&q=80',
        ],
        caption: 'Soft rose gold shimmer base paired with loose Hollywood curls for an evening reception.',
        postedToInstagram: true,
      },
    ];
    for (const g of looks) {
      await prisma.galleryPhoto.create({
        data: {
          beauticianId: b.id,
          title: g.title,
          place: g.place,
          imageUrl: g.imageUrl,
          extraImages: g.extraImages,
          caption: g.caption,
          postedToInstagram: g.postedToInstagram,
        },
      });
    }
    console.log('Gallery seeded.');
  }

  // 5. Expenses for November
  const expCount = await prisma.expense.count({ where: { beauticianId: b.id } });
  if (expCount === 0) {
    console.log('Seeding expenses...');
    const expenses = [
      { title: 'MAC & Kryolan Base Refills', category: 'cosmetics' as const, amountPaise: 850000n, date: new Date('2026-11-05T00:00:00Z') },
      { title: 'Hair Extensions & Styling Sprays', category: 'hair_products' as const, amountPaise: 420000n, date: new Date('2026-11-10T00:00:00Z') },
      { title: 'Studio Rent & Power', category: 'rent' as const, amountPaise: 1500000n, date: new Date('2026-11-01T00:00:00Z') },
      { title: 'Travel & Cab for Race Course Muhurtham', category: 'travel' as const, amountPaise: 250000n, date: new Date('2026-11-20T00:00:00Z') },
    ];
    for (const exp of expenses) {
      await prisma.expense.create({
        data: {
          beauticianId: b.id,
          title: exp.title,
          category: exp.category,
          amountPaise: exp.amountPaise,
          expenseDate: exp.date,
        },
      });
    }
    console.log('Expenses seeded.');
  }

  console.log('Seeding completed successfully!');
}

seed()
  .catch(console.error)
  .finally(() => prisma.$disconnect());
