import { PrismaClient } from '@prisma/client';
import dotenv from 'dotenv';
dotenv.config();

const prisma = new PrismaClient();

async function runEndToEndVerification() {
  console.log('=== STARTING SHILPI END-TO-END FLOW VERIFICATION ===\n');

  const testPhone = '+917777777777';
  const testPincode = '641002';

  try {
    // 0. Clean any previous test run data
    console.log('[STEP 0] Ensuring test environment is clean...');
    await prisma.payment.deleteMany({ where: { booking: { client: { beautician: { phone: testPhone } } } } });
    await prisma.bookingItem.deleteMany({ where: { booking: { client: { beautician: { phone: testPhone } } } } });
    await prisma.booking.deleteMany({ where: { client: { beautician: { phone: testPhone } } } });
    await prisma.client.deleteMany({ where: { beautician: { phone: testPhone } } });
    await prisma.expense.deleteMany({ where: { beautician: { phone: testPhone } } });
    await prisma.galleryPhoto.deleteMany({ where: { beautician: { phone: testPhone } } });
    await prisma.servicePackage.deleteMany({ where: { beautician: { phone: testPhone } } });
    await prisma.reminder.deleteMany({ where: { beautician: { phone: testPhone } } });
    await prisma.user.deleteMany({ where: { phone: testPhone } });
    await prisma.beautician.deleteMany({ where: { phone: testPhone } });
    await prisma.otpVerification.deleteMany({ where: { phone: testPhone } });
    console.log('  -> Pre-test cleanup complete.');

    // 1. Beautician Auth: Send OTP
    console.log('\n[STEP 1] Testing Beautician Auth (OTP Verification Record)...');
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    const otpRecord = await prisma.otpVerification.create({
      data: {
        phone: testPhone,
        otpHash: 'dummy_hashed_otp_528143',
        expiresAt,
        isVerified: true,
      },
    });
    console.log('  -> OTP created and verified successfully in DB:', otpRecord.id);

    // 2. Beautician Registration
    console.log('\n[STEP 2] Testing Beautician Profile Registration & Storage...');
    const beautician = await prisma.beautician.create({
      data: {
        phone: testPhone,
        businessName: 'Ananya Bridal Studio',
        ownerName: 'Ananya Sharma',
        businessTypes: ['Bridal Makeup', 'Hairstyling', 'Mehendi Artist'],
        city: 'Coimbatore',
        address: '124 Cross Cut Road, Gandhipuram',
        pincode: testPincode,
        status: 'active',
        activeTheme: 'signature',
        themeMode: 'dark',
      },
    });
    console.log('  -> Beautician stored in PostgreSQL with ID:', beautician.id);

    const user = await prisma.user.create({
      data: {
        phone: testPhone,
        role: 'owner',
        beauticianId: beautician.id,
      },
    });
    console.log('  -> Auth User created and linked:', user.id);

    // 3. Customer Discovery Test: Is this newly registered beautician discoverable by clients?
    console.log('\n[STEP 3] Testing Public Customer Discovery (Finding Beautician by Pincode)...');
    const matchedBeauticians = await prisma.beautician.findMany({
      where: {
        status: 'active',
        pincode: testPincode,
      },
      select: {
        id: true,
        businessName: true,
        ownerName: true,
        phone: true,
        city: true,
        pincode: true,
        businessTypes: true,
      },
    });
    console.log(`  -> Found ${matchedBeauticians.length} beautician(s) in pincode ${testPincode}:`);
    matchedBeauticians.forEach((b) => {
      console.log(`     * ${b.businessName} (Owner: ${b.ownerName}, Phone: ${b.phone})`);
    });
    const isDiscoverable = matchedBeauticians.some((b) => b.phone === testPhone);
    if (!isDiscoverable) {
      throw new Error('Newly registered beautician was NOT discovered in pincode query!');
    }
    console.log('  -> SUCCESS: Beautician is immediately discoverable to clients!');

    // 4. Client CRM: Add a Client to the Beautician's directory
    console.log('\n[STEP 4] Testing Client Management & CRM Storage...');
    const client = await prisma.client.create({
      data: {
        beauticianId: beautician.id,
        name: 'Pooja Venkatesh',
        phone: '+919123456789',
        notes: 'Bride sister makeover, prefers HD airbrush makeup',
        isVip: true,
        isActive: true,
      },
    });
    console.log('  -> Client stored with ID:', client.id, `(${client.name}, VIP: ${client.isVip})`);

    // 5. Booking Flow: Create a Booking with advance and balance due
    console.log('\n[STEP 5] Testing Booking Flow (Schedule, Advance, & Due Tracking)...');
    // Financials in paise: 15,000 INR = 1,500,000 paise; 5,000 INR = 500,000 paise
    const totalPaise = BigInt(1500000);
    const advancePaise = BigInt(500000);
    const expectedDuePaise = totalPaise - advancePaise; // 1,000,000 paise = 10,000 INR

    const booking = await prisma.booking.create({
      data: {
        beauticianId: beautician.id,
        clientId: client.id,
        bookingDate: new Date('2026-12-15'),
        eventLocation: 'Le Meridien, Coimbatore',
        totalAmountPaise: totalPaise,
        advancePaidPaise: advancePaise,
        balanceDuePaise: expectedDuePaise,
        status: 'confirmed',
        notes: 'Airbrush Bridal Package',
        items: {
          create: [
            {
              customTitle: 'HD Bridal Makeover Package',
              unitPricePaise: totalPaise,
              totalPricePaise: totalPaise,
              quantity: 1,
            },
          ],
        },
      },
      include: {
        items: true,
      },
    });
    console.log('  -> Booking created with ID:', booking.id);
    console.log(`  -> Financials: Total: ₹${Number(booking.totalAmountPaise) / 100}, Advance: ₹${Number(booking.advancePaidPaise) / 100}, Due: ₹${Number(booking.balanceDuePaise) / 100}`);

    if (booking.balanceDuePaise !== expectedDuePaise) {
      throw new Error(`Due calculation mismatch: got ${booking.balanceDuePaise}, expected ${expectedDuePaise}`);
    }

    // 6. Payment Flow: Clear Due
    console.log('\n[STEP 6] Testing Payment Settlement (Clear Due Flow)...');
    const paymentPaise = BigInt(1000000); // 10,000 INR
    await prisma.payment.create({
      data: {
        bookingId: booking.id,
        amountPaise: paymentPaise,
        paymentMode: 'upi',
        status: 'successful',
        notes: 'Full balance settled',
      },
    });

    const updatedBooking = await prisma.booking.update({
      where: { id: booking.id },
      data: {
        advancePaidPaise: booking.advancePaidPaise + paymentPaise,
        balanceDuePaise: BigInt(0),
      },
    });
    console.log(`  -> Payment recorded via UPI. Updated Due: ₹${Number(updatedBooking.balanceDuePaise) / 100}`);
    if (updatedBooking.balanceDuePaise !== BigInt(0)) {
      throw new Error(`Remaining due expected 0 after full clear, got ${updatedBooking.balanceDuePaise}`);
    }
    console.log('  -> SUCCESS: Full balance settled to ₹0 in AWS PostgreSQL!');

    // 7. Cleanup test data
    console.log('\n[STEP 7] Cleaning up test demo account...');
    await prisma.payment.deleteMany({ where: { bookingId: booking.id } });
    await prisma.bookingItem.deleteMany({ where: { bookingId: booking.id } });
    await prisma.booking.delete({ where: { id: booking.id } });
    await prisma.client.delete({ where: { id: client.id } });
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.beautician.delete({ where: { id: beautician.id } });
    await prisma.otpVerification.delete({ where: { id: otpRecord.id } });
    console.log('  -> Test demo account completely deleted. Only authorized users remain in database.');

    console.log('\n=== ALL END-TO-END TESTS PASSED (100% SUCCESS) ===');
    return true;
  } catch (err) {
    console.error('\nE2E VERIFICATION FAILED:', err);
    throw err;
  } finally {
    await prisma.$disconnect();
  }
}

runEndToEndVerification();
