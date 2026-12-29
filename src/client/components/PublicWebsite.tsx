import { useEffect, useState } from 'react';
import { ShieldCheck, Cpu, LineChart, Lock } from 'lucide-react';
import type { SubscriptionPlan } from '../../server/platformStore';
import { apiUrl } from '../config';

interface Props {
  onOpenTerminal: () => void;
  onOpenAccount: (planId?: string) => void;
}

export function PublicWebsite({ onOpenTerminal, onOpenAccount }: Props) {
  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [complianceNote, setComplianceNote] = useState('');

  useEffect(() => {
    fetch(apiUrl('/api/public/plans'))
      .then((r) => r.json())
      .then((data: { plans?: SubscriptionPlan[]; complianceNote?: string }) => {
        if (Array.isArray(data.plans)) setPlans(data.plans);
        if (data.complianceNote) setComplianceNote(data.complianceNote);
      })
      .catch(() => {});
  }, []);

  return (
    <div className="space-y-16 py-6">
      {/* Hero Section */}
      <section className="max-w-3xl space-y-6">
        <p className="text-xs font-medium text-sky-400 tracking-wide">
          Conservative Deriv Accumulator Automation
        </p>
        <h1 className="font-display text-4xl md:text-5xl font-semibold tracking-tight text-slate-100 leading-tight [text-wrap:balance]">
          Discipline-first automated scalping with zero paid AI dependencies.
        </h1>
        <p className="text-base text-slate-400 leading-relaxed max-w-2xl">
          APEX Accumulator Scalper AI combines 12 independent market strategies, a weighted
          80/100 ensemble gate, official Deriv API quote validation, continuous early-sale
          monitoring, and hard demo-first risk limits—built entirely on transparent, locally
          executable open-source software.
        </p>
        <div className="flex flex-wrap items-center gap-3 pt-2">
          <button
            onClick={onOpenTerminal}
            className="px-5 py-2.5 bg-sky-600 hover:bg-sky-500 text-white text-sm font-medium rounded-md transition-colors whitespace-nowrap"
          >
            Open Live Terminal
          </button>
          <button
            onClick={() => onOpenAccount()}
            className="px-5 py-2.5 bg-[#111827] hover:bg-slate-800 border border-slate-700 text-slate-200 text-sm font-medium rounded-md transition-colors whitespace-nowrap"
          >
            Create Demo Account
          </button>
        </div>
      </section>

      {/* Core Capabilities */}
      <section className="border-t border-slate-800/80 pt-12 space-y-8">
        <h2 className="font-display text-2xl font-semibold text-slate-100">
          Platform Architecture
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
          <div className="bg-[#111827] border border-slate-800 rounded-md p-5 space-y-2.5">
            <Cpu className="w-5 h-5 text-sky-400" />
            <h3 className="font-display text-sm font-semibold text-slate-100">
              01. 12-Strategy Ensemble
            </h3>
            <p className="text-xs text-slate-400 leading-relaxed">
              Multi-timeframe trend, EMA slope, pullback, breakout/retest, momentum, tick pressure,
              S/R rejection, structure, volatility compression, range detection, exhaustion, and spike guard.
            </p>
          </div>

          <div className="bg-[#111827] border border-slate-800 rounded-md p-5 space-y-2.5">
            <ShieldCheck className="w-5 h-5 text-emerald-400" />
            <h3 className="font-display text-sm font-semibold text-slate-100">
              02. Conservative Risk Gates
            </h3>
            <p className="text-xs text-slate-400 leading-relaxed">
              Max 1 open contract, 0.25% stake budget target, max 2 consecutive losses, 1% daily and
              3% weekly shutdowns. Zero martingale, zero grid recovery, demo mode locked by default.
            </p>
          </div>

          <div className="bg-[#111827] border border-slate-800 rounded-md p-5 space-y-2.5">
            <LineChart className="w-5 h-5 text-amber-400" />
            <h3 className="font-display text-sm font-semibold text-slate-100">
              03. Local Explainable AI
            </h3>
            <p className="text-xs text-slate-400 leading-relaxed">
              Locally running statistical pattern analysis, false-breakout tracking, score calibration,
              and bounded correlation weight suggestions—zero OpenAI/Gemini fees.
            </p>
          </div>

          <div className="bg-[#111827] border border-slate-800 rounded-md p-5 space-y-2.5">
            <Lock className="w-5 h-5 text-slate-300" />
            <h3 className="font-display text-sm font-semibold text-slate-100">
              04. Encrypted Token Vault
            </h3>
            <p className="text-xs text-slate-400 leading-relaxed">
              Customers authorize via their own Deriv API token encrypted with AES-256-GCM.
              Passwords are never requested, tokens are never shared, and revocation is instant.
            </p>
          </div>
        </div>
      </section>

      {/* Pricing & Licensing */}
      <section className="border-t border-slate-800/80 pt-12 space-y-8">
        <div className="space-y-2">
          <h2 className="font-display text-2xl font-semibold text-slate-100">
            Transparent Software Licensing
          </h2>
          <p className="text-sm text-slate-400">
            Subscriptions cover software tooling and hosting utilities only. Licensing never guarantees trading profits.
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-stretch">
          {plans.map((plan) => (
            <div
              key={plan.id}
              className="bg-[#111827] border border-slate-800 rounded-md p-6 flex flex-col justify-between gap-6"
            >
              <div className="space-y-4">
                <div>
                  <h3 className="font-display text-lg font-semibold text-slate-100">{plan.name}</h3>
                  <p className="text-xs text-slate-400 mt-1">{plan.audience}</p>
                </div>
                <div className="font-mono-data text-3xl font-semibold text-slate-100">
                  {plan.priceUsdMonthly === 0 ? '$0' : `$${plan.priceUsdMonthly}`}
                  <span className="text-xs font-sans font-normal text-slate-400 ml-1">
                    / month
                  </span>
                </div>
                <div className="text-xs text-slate-400 border-y border-slate-800 py-2.5 font-mono-data">
                  Up to {plan.maxDevices} active device(s) · {plan.maxSymbols} symbols
                </div>
                <ul className="space-y-2 text-xs text-slate-300">
                  {plan.features.map((f, i) => (
                    <li key={i} className="leading-relaxed">
                      • {f}
                    </li>
                  ))}
                </ul>
              </div>
              <div className="space-y-2">
                <button
                  onClick={() => onOpenAccount(plan.id)}
                  className="w-full py-2.5 px-4 bg-slate-800 hover:bg-sky-600 text-slate-100 text-xs font-medium rounded-md transition-colors"
                >
                  {plan.priceUsdMonthly === 0 ? 'Start Free Demo Tier' : `Select ${plan.name}`}
                </button>
                <p className="text-[11px] text-slate-500">{plan.disclaimer}</p>
              </div>
            </div>
          ))}
        </div>
        {complianceNote && <p className="text-xs text-slate-500">{complianceNote}</p>}
      </section>

      {/* Support, Terms, Privacy & Kenya Compliance */}
      <section className="border-t border-slate-800/80 pt-12 grid grid-cols-1 lg:grid-cols-2 gap-10 text-xs text-slate-400 leading-relaxed">
        <div className="space-y-3">
          <h3 className="font-display text-base font-semibold text-slate-100">
            Support & Deployment
          </h3>
          <p>
            Run APEX locally on Node.js 22 or deploy the included Docker Compose stack on an
            always-on VPS. Free cloud tiers sleep during inactivity and must never be used for
            unattended 24/7 live contract monitoring.
          </p>
          <p>
            Recommended testing workflow: operate exclusively on a Deriv virtual/demo account,
            review daily learning reports and CSV trade exports, and verify behavior during
            volatility spikes before considering any live authorization.
          </p>
        </div>

        <div className="space-y-3">
          <h3 className="font-display text-base font-semibold text-slate-100">
            Terms, Risk Disclosures & Kenya Compliance
          </h3>
          <p>
            <strong className="text-slate-200">High-Risk Warning:</strong> Deriv Accumulator
            contracts can lose the entire stake immediately if price touches or exits either
            barrier and early selling is unavailable or cannot execute in time. Planned stake
            percentages are sizing targets, not guaranteed maximum losses.
          </p>
          <p>
            <strong className="text-slate-200">Privacy & Compliance:</strong> No guaranteed
            returns are ever promised. Before commercial launch in Kenya, operators should
            complete independent legal review covering Capital Markets Authority (CMA)
            requirements and Kenya Data Protection Act, 2019 (ODPC) obligations.
          </p>
        </div>
      </section>
    </div>
  );
}
