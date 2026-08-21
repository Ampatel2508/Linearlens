/**
 * LinearLens — Prisma Seed Script
 * Populates MongoDB with realistic demo data for the Admin Panel.
 *
 * Run: npx ts-node prisma/seed.ts
 */

import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import * as fs from 'node:fs';
import * as path from 'node:path';

const prisma = new PrismaClient();

// ─── Helpers ─────────────────────────────────────────────────────────────────

function daysAgo(n: number): Date {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d;
}

function hoursAgo(n: number): Date {
  const d = new Date();
  d.setHours(d.getHours() - n);
  return d;
}

function randomBetween(min: number, max: number) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

// ─── Seed Data ────────────────────────────────────────────────────────────────

async function main() {
  console.log('🌱  Clearing existing data...');

  // Delete in dependency order (leaves → roots)
  await prisma.callScore.deleteMany();
  await prisma.transcript.deleteMany();
  await prisma.suggestedQuestion.deleteMany();
  await prisma.call.deleteMany();
  await prisma.teamQuestion.deleteMany();
  await prisma.teamMember.deleteMany();
  await prisma.team.deleteMany();
  await prisma.role.deleteMany();
  await prisma.workspaceMember.deleteMany();
  await prisma.workspaceInvitation.deleteMany();
  await prisma.workspace.deleteMany();
  await prisma.emailOTP.deleteMany();
  await prisma.refreshToken.deleteMany();
  await prisma.agent.deleteMany();

  console.log('✅  Cleared. Seeding fresh data...\n');

  const hashedPassword = await bcrypt.hash('Test@1234', 10);
  const adminHashedPassword = await bcrypt.hash('Admin@1234', 10);

  // ─── Agents (Users) ────────────────────────────────────────────────────────

  console.log('👤  Creating agents...');

  // Create Super Admin Account
  const adminAgent = await prisma.agent.create({
    data: {
      name: 'Super Admin',
      email: 'admin@linearlens.io',
      hashed_password: adminHashedPassword,
      team_type: 'MANAGEMENT',
      role: 'admin',
      status: 'active',
      isEmailVerified: true,
      is_logged_in: false,
      created_at: daysAgo(100),
      last_login_at: new Date(),
    },
  });

  const agentData = [
    { name: 'Arjun Mehta',     email: 'arjun.mehta@acmecorp.io',      status: 'active',    createdDaysAgo: 90,  lastLoginHoursAgo: 2  },
    { name: 'Priya Sharma',    email: 'priya.sharma@acmecorp.io',      status: 'active',    createdDaysAgo: 85,  lastLoginHoursAgo: 5  },
    { name: 'Rohan Das',       email: 'rohan.das@startuphq.io',        status: 'active',    createdDaysAgo: 60,  lastLoginHoursAgo: 12 },
    { name: 'Sneha Patel',     email: 'sneha.patel@startuphq.io',      status: 'suspended', createdDaysAgo: 55,  lastLoginHoursAgo: 48 },
    { name: 'Vikram Nair',     email: 'vikram.nair@globalreach.com',   status: 'active',    createdDaysAgo: 45,  lastLoginHoursAgo: 1  },
    { name: 'Anjali Gupta',    email: 'anjali.gupta@globalreach.com',  status: 'active',    createdDaysAgo: 40,  lastLoginHoursAgo: 3  },
    { name: 'Karan Singh',     email: 'karan.singh@globalreach.com',   status: 'active',    createdDaysAgo: 38,  lastLoginHoursAgo: 8  },
    { name: 'Meera Joshi',     email: 'meera.joshi@nexaworks.io',      status: 'active',    createdDaysAgo: 20,  lastLoginHoursAgo: 24 },
    { name: 'Deepak Rao',      email: 'deepak.rao@nexaworks.io',       status: 'active',    createdDaysAgo: 18,  lastLoginHoursAgo: 6  },
    { name: 'Tanvi Kulkarni',  email: 'tanvi.kulkarni@nexaworks.io',   status: 'active',    createdDaysAgo: 10,  lastLoginHoursAgo: 0  },
  ];

  const agents = await Promise.all(
    agentData.map((a) =>
      prisma.agent.create({
        data: {
          name: a.name,
          email: a.email,
          hashed_password: hashedPassword,
          team_type: 'SALES',
          role: 'agent',
          status: a.status,
          isEmailVerified: true,
          is_logged_in: false,
          created_at: daysAgo(a.createdDaysAgo),
          last_login_at: a.lastLoginHoursAgo === 0 ? new Date() : hoursAgo(a.lastLoginHoursAgo),
        },
      }),
    ),
  );

  console.log(`   ✔ ${agents.length} agents created`);

  // ─── Workspaces ────────────────────────────────────────────────────────────

  console.log('🏢  Creating workspaces...');

  const wsAcme = await prisma.workspace.create({
    data: {
      name: 'Acme Corp',
      slug: 'acme-corp',
      description: 'Sales & Support team for Acme Corporation',
      status: 'ACTIVE',
      createdAt: daysAgo(88),
      updatedAt: daysAgo(1),
    },
  });

  const wsStartup = await prisma.workspace.create({
    data: {
      name: 'StartupHQ',
      slug: 'startup-hq',
      description: 'Early-stage sales team for StartupHQ',
      status: 'ACTIVE',
      createdAt: daysAgo(58),
      updatedAt: daysAgo(2),
    },
  });

  const wsGlobal = await prisma.workspace.create({
    data: {
      name: 'GlobalReach',
      slug: 'global-reach',
      description: 'International outbound sales workspace',
      status: 'ACTIVE',
      createdAt: daysAgo(42),
      updatedAt: hoursAgo(4),
    },
  });

  const wsNexa = await prisma.workspace.create({
    data: {
      name: 'NexaWorks',
      slug: 'nexa-works',
      description: 'Customer success and support workspace',
      status: 'ACTIVE',
      createdAt: daysAgo(19),
      updatedAt: hoursAgo(1),
    },
  });

  const workspaces = [wsAcme, wsStartup, wsGlobal, wsNexa];
  console.log(`   ✔ ${workspaces.length} workspaces created`);

  // ─── Workspace Members ─────────────────────────────────────────────────────

  console.log('🔗  Creating workspace memberships...');

  // ACME: Arjun (owner) + Priya (member)
  const wmArjunAcme = await prisma.workspaceMember.create({
    data: {
      workspaceId: wsAcme.id,
      agentId: agents[0].id,   // Arjun
      role: 'OWNER',
      status: 'ACTIVE',
      joinedAt: daysAgo(88),
    },
  });

  const wmPriyaAcme = await prisma.workspaceMember.create({
    data: {
      workspaceId: wsAcme.id,
      agentId: agents[1].id,   // Priya
      role: 'TEAM_LEAD',
      status: 'ACTIVE',
      joinedAt: daysAgo(84),
    },
  });

  // STARTUP: Rohan (owner) + Sneha (member, suspended)
  const wmRohanStartup = await prisma.workspaceMember.create({
    data: {
      workspaceId: wsStartup.id,
      agentId: agents[2].id,   // Rohan
      role: 'OWNER',
      status: 'ACTIVE',
      joinedAt: daysAgo(58),
    },
  });

  const wmSnehaStartup = await prisma.workspaceMember.create({
    data: {
      workspaceId: wsStartup.id,
      agentId: agents[3].id,   // Sneha
      role: 'MEMBER',
      status: 'ACTIVE',
      joinedAt: daysAgo(54),
    },
  });

  // GLOBAL: Vikram (owner) + Anjali (team_lead) + Karan (member)
  const wmVikramGlobal = await prisma.workspaceMember.create({
    data: {
      workspaceId: wsGlobal.id,
      agentId: agents[4].id,   // Vikram
      role: 'OWNER',
      status: 'ACTIVE',
      joinedAt: daysAgo(42),
    },
  });

  const wmAnjaliGlobal = await prisma.workspaceMember.create({
    data: {
      workspaceId: wsGlobal.id,
      agentId: agents[5].id,   // Anjali
      role: 'TEAM_LEAD',
      status: 'ACTIVE',
      joinedAt: daysAgo(39),
    },
  });

  const wmKaranGlobal = await prisma.workspaceMember.create({
    data: {
      workspaceId: wsGlobal.id,
      agentId: agents[6].id,   // Karan
      role: 'MEMBER',
      status: 'ACTIVE',
      joinedAt: daysAgo(37),
    },
  });

  // NEXA: Meera (owner) + Deepak (team_lead) + Tanvi (member)
  const wmMeeraNexa = await prisma.workspaceMember.create({
    data: {
      workspaceId: wsNexa.id,
      agentId: agents[7].id,   // Meera
      role: 'OWNER',
      status: 'ACTIVE',
      joinedAt: daysAgo(19),
    },
  });

  const wmDeepakNexa = await prisma.workspaceMember.create({
    data: {
      workspaceId: wsNexa.id,
      agentId: agents[8].id,   // Deepak
      role: 'TEAM_LEAD',
      status: 'ACTIVE',
      joinedAt: daysAgo(17),
    },
  });

  const wmTanviNexa = await prisma.workspaceMember.create({
    data: {
      workspaceId: wsNexa.id,
      agentId: agents[9].id,   // Tanvi
      role: 'MEMBER',
      status: 'ACTIVE',
      joinedAt: daysAgo(10),
    },
  });

  // Cross-workspace: Arjun also in GlobalReach as member
  const wmArjunGlobal = await prisma.workspaceMember.create({
    data: {
      workspaceId: wsGlobal.id,
      agentId: agents[0].id,   // Arjun
      role: 'MEMBER',
      status: 'ACTIVE',
      joinedAt: daysAgo(30),
    },
  });

  console.log('   ✔ Workspace memberships created');

  // ─── Teams ─────────────────────────────────────────────────────────────────

  console.log('👥  Creating teams...');

  const teamAcmeSales = await prisma.team.create({
    data: {
      workspaceId: wsAcme.id,
      name: 'Sales Team',
      teamType: 'SALES',
      description: 'Outbound sales team for Acme Corp',
      color: '#2563eb',
      isActive: true,
      createdBy: agents[0].id,
      createdAt: daysAgo(86),
      updatedAt: daysAgo(10),
    },
  });

  const teamAcmeSupport = await prisma.team.create({
    data: {
      workspaceId: wsAcme.id,
      name: 'Support Team',
      teamType: 'SUPPORT',
      description: 'Customer support for Acme Corp',
      color: '#10b981',
      isActive: true,
      createdBy: agents[1].id,
      createdAt: daysAgo(80),
      updatedAt: daysAgo(5),
    },
  });

  const teamGlobalOutbound = await prisma.team.create({
    data: {
      workspaceId: wsGlobal.id,
      name: 'Outbound Squad',
      teamType: 'SALES',
      description: 'International outbound calls team',
      color: '#f59e0b',
      isActive: true,
      createdBy: agents[4].id,
      createdAt: daysAgo(40),
      updatedAt: daysAgo(3),
    },
  });

  const teamGlobalQA = await prisma.team.create({
    data: {
      workspaceId: wsGlobal.id,
      name: 'QA Reviewers',
      teamType: 'QA',
      description: 'Quality assurance team',
      color: '#8b5cf6',
      isActive: true,
      createdBy: agents[4].id,
      createdAt: daysAgo(35),
      updatedAt: daysAgo(2),
    },
  });

  const teamNexaCS = await prisma.team.create({
    data: {
      workspaceId: wsNexa.id,
      name: 'Customer Success',
      teamType: 'SUPPORT',
      description: 'Customer success & retention',
      color: '#ec4899',
      isActive: true,
      createdBy: agents[7].id,
      createdAt: daysAgo(18),
      updatedAt: daysAgo(1),
    },
  });

  console.log(`   ✔ 5 teams created`);

  // ─── Team Members ──────────────────────────────────────────────────────────

  console.log('🧑‍🤝‍🧑  Adding team members...');

  await prisma.teamMember.createMany({
    data: [
      // Acme - Sales Team
      { teamId: teamAcmeSales.id,    workspaceMemberId: wmArjunAcme.id,   roleInTeam: 'TEAM_LEAD', isActive: true, joinedAt: daysAgo(86) },
      { teamId: teamAcmeSales.id,    workspaceMemberId: wmPriyaAcme.id,   roleInTeam: 'AGENT',     isActive: true, joinedAt: daysAgo(84) },
      // Acme - Support Team
      { teamId: teamAcmeSupport.id,  workspaceMemberId: wmPriyaAcme.id,   roleInTeam: 'TEAM_LEAD', isActive: true, joinedAt: daysAgo(80) },
      // GlobalReach - Outbound
      { teamId: teamGlobalOutbound.id, workspaceMemberId: wmVikramGlobal.id, roleInTeam: 'TEAM_LEAD', isActive: true, joinedAt: daysAgo(40) },
      { teamId: teamGlobalOutbound.id, workspaceMemberId: wmAnjaliGlobal.id, roleInTeam: 'AGENT',     isActive: true, joinedAt: daysAgo(39) },
      { teamId: teamGlobalOutbound.id, workspaceMemberId: wmKaranGlobal.id,  roleInTeam: 'AGENT',     isActive: true, joinedAt: daysAgo(37) },
      { teamId: teamGlobalOutbound.id, workspaceMemberId: wmArjunGlobal.id,  roleInTeam: 'AGENT',     isActive: true, joinedAt: daysAgo(30) },
      // GlobalReach - QA
      { teamId: teamGlobalQA.id,     workspaceMemberId: wmAnjaliGlobal.id, roleInTeam: 'QA_REVIEWER', isActive: true, joinedAt: daysAgo(35) },
      // Nexa - CS
      { teamId: teamNexaCS.id,       workspaceMemberId: wmMeeraNexa.id,   roleInTeam: 'TEAM_LEAD', isActive: true, joinedAt: daysAgo(18) },
      { teamId: teamNexaCS.id,       workspaceMemberId: wmDeepakNexa.id,  roleInTeam: 'AGENT',     isActive: true, joinedAt: daysAgo(17) },
      { teamId: teamNexaCS.id,       workspaceMemberId: wmTanviNexa.id,   roleInTeam: 'AGENT',     isActive: true, joinedAt: daysAgo(10) },
    ],
  });

  console.log('   ✔ Team members assigned');

  // ─── Calls ─────────────────────────────────────────────────────────────────

  console.log('📞  Creating calls...');

  const statuses = ['completed', 'completed', 'completed', 'processing', 'failed'];
  const callTypes = ['inbound', 'outbound', 'inbound', 'outbound'];

  // Helper to build a batch of calls for an agent in a workspace
  async function seedCalls(
    agentId: string,
    workspaceId: string,
    count: number,
    maxDaysAgo: number,
  ) {
    for (let i = 0; i < count; i++) {
      const dAgo = randomBetween(1, maxDaysAgo);
      await prisma.call.create({
        data: {
          agent_id: agentId,
          workspaceId: workspaceId,
          call_date: daysAgo(dAgo),
          duration_seconds: randomBetween(60, 900),
          call_type: callTypes[i % callTypes.length],
          team_type: 'SALES',
          processing_status: statuses[i % statuses.length],
          overall_score: randomBetween(55, 98) / 10,
          flagged_for_review: i % 7 === 0,
          created_at: daysAgo(dAgo),
        },
      });
    }
  }

  // Acme Corp calls
  await seedCalls(agents[0].id, wsAcme.id, 18, 88);  // Arjun
  await seedCalls(agents[1].id, wsAcme.id, 12, 84);  // Priya

  // StartupHQ calls
  await seedCalls(agents[2].id, wsStartup.id, 9, 58); // Rohan
  await seedCalls(agents[3].id, wsStartup.id, 5, 54); // Sneha

  // GlobalReach calls
  await seedCalls(agents[4].id, wsGlobal.id, 22, 42); // Vikram
  await seedCalls(agents[5].id, wsGlobal.id, 14, 39); // Anjali
  await seedCalls(agents[6].id, wsGlobal.id, 11, 37); // Karan
  await seedCalls(agents[0].id, wsGlobal.id,  6, 30); // Arjun (cross-workspace)

  // NexaWorks calls
  await seedCalls(agents[7].id, wsNexa.id, 8, 19);   // Meera
  await seedCalls(agents[8].id, wsNexa.id, 10, 17);  // Deepak
  await seedCalls(agents[9].id, wsNexa.id, 4, 10);   // Tanvi

  const totalCalls = await prisma.call.count();
  console.log(`   ✔ ${totalCalls} calls created`);

  // ─── Workspace Invitations ─────────────────────────────────────────────────

  console.log('✉️   Creating workspace invitations...');

  await prisma.workspaceInvitation.createMany({
    data: [
      {
        workspaceId: wsAcme.id,
        invitedEmail: 'newagent@acmecorp.io',
        token: 'invite-acme-001',
        role: 'MEMBER',
        status: 'PENDING',
        invitedById: agents[0].id,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        createdAt: daysAgo(2),
      },
      {
        workspaceId: wsGlobal.id,
        invitedEmail: 'prospect@globalreach.com',
        token: 'invite-global-001',
        role: 'MEMBER',
        status: 'ACCEPTED',
        invitedById: agents[4].id,
        expiresAt: daysAgo(-3),
        createdAt: daysAgo(10),
      },
    ],
  });

  console.log('   ✔ Invitations created');

  // ─── Custom Roles ──────────────────────────────────────────────────────────
  // Demonstrates the RBAC module's "clone a system role, then edit" flow —
  // system roles (owner/team_lead/agent/viewer) live in code, not here.

  console.log('🔐  Creating custom roles...');

  await prisma.role.createMany({
    data: [
      {
        workspaceId: wsGlobal.id,
        key: 'qa_reviewer',
        name: 'QA Reviewer',
        description: 'Team lead permissions, scoped to reviewing calls and coaching agents.',
        baseRoleKey: 'team_lead',
        permissions: [
          'workspace:view',
          'member:view',
          'team:view',
          'team:assign',
          'call:view',
          'call:download',
          'analytics:view',
          'analytics:export',
        ],
        createdBy: agents[4].id, // Vikram (owner)
      },
      {
        workspaceId: wsAcme.id,
        key: 'billing_viewer',
        name: 'Billing Viewer',
        description: 'Read-only access plus analytics export, for finance stakeholders.',
        baseRoleKey: 'viewer',
        permissions: ['workspace:view', 'member:view', 'team:view', 'call:view', 'analytics:view', 'analytics:export'],
        createdBy: agents[0].id, // Arjun (owner)
      },
    ],
  });

  console.log('   ✔ Custom roles created');

  // ─── Team Questions (Evaluation Rubrics & Discovery Checklist) ─────────────

  console.log('📋  Creating team questions & evaluation rubrics...');

  const salesRubricPath = path.join(process.cwd(), 'rubrics', 'sales_rubric.json');
  const supportRubricPath = path.join(process.cwd(), 'rubrics', 'support_rubric.json');
  const qaRubricPath = path.join(process.cwd(), 'rubrics', 'qa_rubric.json');

  const salesRubric = JSON.parse(fs.readFileSync(salesRubricPath, 'utf-8'));
  const supportRubric = JSON.parse(fs.readFileSync(supportRubricPath, 'utf-8'));
  const qaRubric = JSON.parse(fs.readFileSync(qaRubricPath, 'utf-8'));

  // Helper to map rubric parameters to TeamQuestion create inputs
  const mapRubricToQuestions = (teamId: string, addedById: string, params: any[]) => {
    return params.map((p) => ({
      teamId,
      name: p.name,
      text: p.description,
      description: p.description,
      weight: p.weight,
      scoringGuide: p.scoring_guide,
      addedById,
      isActive: true,
    }));
  };

  // Seed Sales Questions (Acme Sales & Global Outbound)
  await prisma.teamQuestion.createMany({
    data: mapRubricToQuestions(teamAcmeSales.id, wmArjunAcme.id, salesRubric.parameters),
  });
  await prisma.teamQuestion.createMany({
    data: mapRubricToQuestions(teamGlobalOutbound.id, wmVikramGlobal.id, salesRubric.parameters),
  });

  // Seed Support Questions (Acme Support & Nexa CS)
  await prisma.teamQuestion.createMany({
    data: mapRubricToQuestions(teamAcmeSupport.id, wmPriyaAcme.id, supportRubric.parameters),
  });
  await prisma.teamQuestion.createMany({
    data: mapRubricToQuestions(teamNexaCS.id, wmMeeraNexa.id, supportRubric.parameters),
  });

  // Seed QA Questions (Global QA Team)
  await prisma.teamQuestion.createMany({
    data: mapRubricToQuestions(teamGlobalQA.id, wmAnjaliGlobal.id, qaRubric.parameters),
  });

  console.log('   ✔ Team questions created (sales, support, and QA rubrics)');

  // ─── Summary ───────────────────────────────────────────────────────────────

  console.log('\n🎉  Seed complete! Summary:');
  console.log(`   Agents         : ${await prisma.agent.count()}`);
  console.log(`   Workspaces     : ${await prisma.workspace.count()}`);
  console.log(`   WS Members     : ${await prisma.workspaceMember.count()}`);
  console.log(`   Teams          : ${await prisma.team.count()}`);
  console.log(`   Team Members   : ${await prisma.teamMember.count()}`);
  console.log(`   Team Questions : ${await prisma.teamQuestion.count()}`);
  console.log(`   Calls          : ${await prisma.call.count()}`);
  console.log(`   Invitations    : ${await prisma.workspaceInvitation.count()}`);
  console.log(`   Custom Roles   : ${await prisma.role.count()}`);
}

main()
  .catch((e) => {
    console.error('❌  Seed failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
