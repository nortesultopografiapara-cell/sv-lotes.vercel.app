'use client';

import { useCallback, useEffect, useState } from 'react';
import Image from 'next/image';
import { ChevronLeft, ChevronRight, Pause, Play } from 'lucide-react';

const SLIDE_INTERVAL_MS = 8000;

const SLIDES = [
  { src: '/login/loteamento-01.webp', alt: 'Vista aérea de loteamento com avenida arborizada e quadras gramadas' },
  { src: '/login/loteamento-02.webp', alt: 'Vista aérea de loteamento urbano com ruas pavimentadas e sinalizadas' },
  { src: '/login/loteamento-03.webp', alt: 'Vista aérea de loteamento com quadras demarcadas e iluminação pública' },
  { src: '/login/loteamento-04.webp', alt: 'Vista aérea de condomínio de chácaras com portaria e área de lazer' },
  { src: '/login/loteamento-05.webp', alt: 'Vista aérea de condomínio residencial com portaria e avenida de palmeiras' },
] as const;

export function LoginShowcase() {
  const [index, setIndex] = useState(0);
  const [pausedByUser, setPausedByUser] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [tabHidden, setTabHidden] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);

  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setReducedMotion(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    const sync = () => setTabHidden(document.visibilityState === 'hidden');
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);

  const paused = pausedByUser || hovered || tabHidden || reducedMotion;

  useEffect(() => {
    if (paused) return;
    const timer = window.setTimeout(() => {
      setIndex((current) => (current + 1) % SLIDES.length);
    }, SLIDE_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [index, paused]);

  const goTo = useCallback((next: number) => {
    setIndex((next + SLIDES.length) % SLIDES.length);
  }, []);

  return (
    <section
      aria-roledescription="carrossel"
      aria-label="Loteamentos geridos com o SV LOTES"
      className="relative h-56 w-full overflow-hidden bg-[#0B1F3A] sm:h-72 md:h-[42dvh] lg:sticky lg:top-0 lg:h-[100dvh]"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {SLIDES.map((slide, i) => {
        const active = i === index;
        return (
          <div
            key={slide.src}
            aria-hidden={!active}
            aria-roledescription="slide"
            aria-label={`${i + 1} de ${SLIDES.length}`}
            className={`absolute inset-0 transition-opacity duration-[1400ms] ease-in-out motion-reduce:transition-none ${
              active ? 'opacity-100' : 'opacity-0'
            }`}
          >
            <Image
              src={slide.src}
              alt={slide.alt}
              fill
              priority={i === 0}
              quality={90}
              sizes="(min-width: 1024px) 55vw, 100vw"
              className={`object-cover transition-transform duration-[9000ms] ease-out motion-reduce:transition-none motion-reduce:transform-none ${
                active ? 'scale-[1.04]' : 'scale-100'
              }`}
            />
          </div>
        );
      })}

      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 bottom-0 h-full bg-gradient-to-t from-[#0B1F3A]/90 via-[#0B1F3A]/55 to-[#0B1F3A]/10 lg:h-3/5 lg:from-[#0B1F3A]/85 lg:via-[#0B1F3A]/35 lg:to-transparent"
      />

      <div className="absolute inset-x-0 bottom-0 px-5 pb-9 sm:px-8 lg:px-14 lg:pb-14">
        <p className="mb-3 hidden text-xs font-semibold uppercase tracking-[0.18em] text-white/80 sm:block">
          Gestão de loteamentos em todo o Brasil
        </p>
        <h2 className="max-w-xl text-2xl font-bold leading-tight text-white sm:text-3xl lg:text-[2.6rem] lg:leading-[1.15]">
          Seu loteamento. Sua gestão.{' '}
          <span className="text-[#F97316]">Seu crescimento.</span>
        </h2>
        <p className="mt-3 hidden max-w-lg text-base leading-relaxed text-white/90 sm:block lg:mt-4 lg:text-lg">
          Do projeto à comercialização, dos contratos ao recebimento. Tudo conectado em uma única plataforma.
        </p>

        <div className="mt-5 flex items-center gap-3 lg:mt-8">
          <button
            type="button"
            onClick={() => goTo(index - 1)}
            aria-label="Imagem anterior"
            className="hidden h-9 w-9 items-center justify-center rounded-full border border-white/30 bg-white/10 text-white backdrop-blur-sm transition-colors hover:bg-white/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#F97316] lg:flex"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <div className="flex items-center gap-2">
            {SLIDES.map((slide, i) => (
              <button
                key={slide.src}
                type="button"
                onClick={() => goTo(i)}
                aria-label={`Mostrar imagem ${i + 1}`}
                aria-current={i === index ? 'true' : undefined}
                className={`h-2 rounded-full transition-all duration-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#F97316] ${
                  i === index ? 'w-7 bg-[#F97316]' : 'w-2 bg-white/60 hover:bg-white'
                }`}
              />
            ))}
          </div>
          <button
            type="button"
            onClick={() => goTo(index + 1)}
            aria-label="Próxima imagem"
            className="hidden h-9 w-9 items-center justify-center rounded-full border border-white/30 bg-white/10 text-white backdrop-blur-sm transition-colors hover:bg-white/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#F97316] lg:flex"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setPausedByUser((value) => !value)}
            aria-label={pausedByUser ? 'Retomar apresentação' : 'Pausar apresentação'}
            aria-pressed={pausedByUser}
            className="ml-1 flex h-8 w-8 items-center justify-center rounded-full border border-white/30 bg-white/10 text-white backdrop-blur-sm transition-colors hover:bg-white/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#F97316] lg:h-9 lg:w-9"
          >
            {pausedByUser ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>
    </section>
  );
}
