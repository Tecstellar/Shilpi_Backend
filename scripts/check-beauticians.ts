import { prisma } from '../src/lib/prisma.js';

async function run() {
  const beauticians = await prisma.beautician.findMany({
    include: {
      _count: {
        select: {
          clients: true,
          bookings: true,
          servicePackages: true,
          expenses: true,
          galleryPhotos: true,
          reminders: true,
        },
      },
    },
  });
  for (const b of beauticians) {
    console.log(`BEAUTICIAN: ${b.phone} | ${b.ownerName} | ${b.businessName}`);
    console.log(`Counts:`, b._count);
  }
}

run()
  .catch(console.error)
  .finally(() => prisma.$disconnect());
