'use client';

import { useEffect, useRef } from 'react';

type FlowStep = {
  title: string;
  icon: 'customer' | 'invoice' | 'bookkeeping' | 'tax' | 'risk' | 'finance' | 'maintenance' | 'review';
  hub?: boolean;
};

const route = 'M85 300 C220 300 255 155 380 170 S585 300 700 275 S910 145 1020 160 S1195 292 1315 300';

export function PublicWorkflowMotion({ steps }: { steps: FlowStep[] }) {
  const stageRef = useRef<HTMLDivElement>(null);
  const pathRef = useRef<SVGPathElement>(null);
  const packetRef = useRef<SVGGElement>(null);

  useEffect(() => {
    const stage = stageRef.current;
    const path = pathRef.current;
    const packet = packetRef.current;
    if (!stage || !path || !packet) return;

    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const length = path.getTotalLength();
    const duration = 10000;
    let running = false;
    let elapsed = 0;
    let lastFrame: number | null = null;
    let frame = 0;

    const place = (progress: number) => {
      const point = path.getPointAtLength(progress * length);
      packet.setAttribute('transform', `translate(${point.x} ${point.y})`);
    };
    const render = (time: number) => {
      if (!running) return;
      if (lastFrame !== null) elapsed = (elapsed + Math.min(40, time - lastFrame)) % duration;
      lastFrame = time;
      place(elapsed / duration);
      frame = window.requestAnimationFrame(render);
    };
    const start = () => {
      if (reduced || running) return;
      running = true;
      lastFrame = null;
      stage.classList.add('is-running');
      frame = window.requestAnimationFrame(render);
    };
    const stop = () => {
      if (!running) return;
      running = false;
      lastFrame = null;
      window.cancelAnimationFrame(frame);
      stage.classList.remove('is-running');
    };

    place(reduced ? 0.5 : 0);
    if (reduced) return;

    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) start();
      else stop();
    }, { rootMargin: '80px 0px', threshold: 0.12 });
    observer.observe(stage);

    const handleVisibility = () => {
      if (document.hidden) stop();
      else {
        const bounds = stage.getBoundingClientRect();
        if (bounds.bottom > 0 && bounds.top < window.innerHeight) start();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', handleVisibility);
      stop();
    };
  }, []);

  return (
    <div ref={stageRef} className="public-v4-flow-stage" aria-label="财税任务自动流转过程">
      <svg className="public-v4-flow-path" viewBox="0 0 1400 470" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id="public-v4-flow-gradient" x1="0" x2="1">
            <stop offset="0" stopColor="#8cc8ff" />
            <stop offset="0.52" stopColor="#2979ec" />
            <stop offset="1" stopColor="#74c9b4" />
          </linearGradient>
        </defs>
        <path d={route} className="public-v4-flow-halo" />
        <path d={route} className="public-v4-flow-base" />
        <path ref={pathRef} d={route} className="public-v4-flow-active" />
        <g ref={packetRef} className="public-v4-flow-packet">
          <circle r="18" fill="#3d91f4" className="public-v4-flow-packet-halo" />
          <circle r="5" fill="#ffffff" stroke="#2d83ef" strokeWidth="3" />
        </g>
      </svg>
      <span className="public-v4-mobile-track" aria-hidden="true"><i /></span>
      {steps.map((step, index) => (
        <article className={`public-v4-flow-node node-${index + 1}${step.hub ? ' is-hub' : ''}`} key={step.title}>
          <span className="public-v4-node-icon">
            {step.hub ? <WorkflowLogo /> : <WorkflowIcon name={step.icon} />}
          </span>
          <strong>{step.title}</strong>
        </article>
      ))}
    </div>
  );
}

function WorkflowLogo() {
  return (
    <span className="public-v4-hub-logo" aria-hidden="true">
      <i /><i /><i /><i />
    </span>
  );
}

function WorkflowIcon({ name }: { name: FlowStep['icon'] }) {
  if (name === 'customer') return <svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4" /><path d="M5 21c0-5 2.8-8 7-8s7 3 7 8" /></svg>;
  if (name === 'risk') return <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6" /><path d="m16 16 5 5M11 8v6M8 11h6" /></svg>;
  if (name === 'bookkeeping') return <svg viewBox="0 0 24 24"><path d="M5 4h14v16H5zM8 8h8M8 12h3M13 12h3M8 16h3M13 16h3" /></svg>;
  return <svg viewBox="0 0 24 24"><path d="M5 4h14v16H5zM8 8h8M8 12h8M8 16h5" /><path d="m14 16 2 2 4-5" /></svg>;
}
