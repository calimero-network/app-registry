import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Search, Package, User, ArrowUpRight, BadgeCheck } from 'lucide-react';
import { getApps } from '@/lib/api';
import { usePageMeta } from '@/lib/seo';

export default function DevelopersPage() {
  usePageMeta({
    title: 'Developers',
    description:
      'The publishers behind the applications in the Calimero registry, and what each of them has signed.',
  });

  const [searchTerm, setSearchTerm] = useState('');

  const { data: apps = [], isLoading } = useQuery({
    queryKey: ['apps'],
    queryFn: () => getApps(),
  });

  const uniqueAuthors = Array.from(
    new Set(
      apps.map(app => app.developer_pubkey).filter(a => a && a !== 'Unknown')
    )
  );

  const developers = uniqueAuthors.map(author => {
    const developerApps = apps.filter(app => app.developer_pubkey === author);
    return {
      pubkey: author,
      verified: developerApps.some(app => app.verified),
      appCount: developerApps.length,
      latestApp: developerApps[0]?.name || 'Unknown',
    };
  });

  const filteredDevelopers = developers.filter(dev => {
    const q = searchTerm.toLowerCase();
    return (
      dev.pubkey.toLowerCase().includes(q) ||
      dev.latestApp.toLowerCase().includes(q)
    );
  });

  if (isLoading) {
    return (
      <div className='space-y-6'>
        <div className='animate-pulse space-y-4'>
          <div className='h-5 bg-ink/[0.06] rounded w-1/4'></div>
          <div className='h-3.5 bg-ink/[0.06] rounded w-1/3'></div>
          <div className='space-y-3 mt-6'>
            {[1, 2, 3].map(i => (
              <div key={i} className='h-16 bg-ink/[0.04] rounded-lg'></div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className='space-y-6'>
      {/* Header */}
      <div className='animate-fade-in'>
        <p className='eyebrow mb-3'>Publishers</p>
        <h1 className='text-xl font-semibold text-neutral-100'>Developers</h1>
        <p className='mt-3 max-w-[65ch] text-[17px] text-neutral-400 font-normal'>
          The publishers behind the apps in the registry, and what each of them
          has signed.
        </p>
      </div>

      {/* Search */}
      <div className='relative max-w-sm'>
        <Search className='absolute left-3 top-1/2 -translate-y-1/2 text-neutral-500 h-3.5 w-3.5' />
        <input
          type='text'
          placeholder='Search developers or apps...'
          value={searchTerm}
          onChange={e => setSearchTerm(e.target.value)}
          className='input pl-9'
        />
      </div>

      {/* List */}
      {filteredDevelopers.length === 0 ? (
        <div className='text-center py-16'>
          <User className='mx-auto h-8 w-8 text-neutral-600' />
          <p className='mt-3 text-[15px] text-neutral-400'>
            {searchTerm
              ? 'No developers match your search.'
              : 'No developers have published applications yet.'}
          </p>
        </div>
      ) : (
        <div className='space-y-2'>
          {filteredDevelopers.map(developer => (
            <DeveloperCard key={developer.pubkey} developer={developer} />
          ))}
        </div>
      )}
    </div>
  );
}

function DeveloperCard({
  developer,
}: {
  developer: {
    pubkey: string;
    verified: boolean;
    appCount: number;
    latestApp: string;
  };
}) {
  const displayName = developer.pubkey;
  return (
    <Link
      to={`/developers/${encodeURIComponent(developer.pubkey)}`}
      className='group block rounded-xl border border-line bg-ink/[0.02] px-4 py-3 transition-colors duration-150 hover:border-line-strong hover:bg-ink/[0.04]'
    >
      <div className='flex items-center justify-between'>
        <div className='flex items-center gap-3 min-w-0'>
          <div className='flex items-center justify-center w-8 h-8 rounded-full bg-ink/[0.06] border border-line flex-shrink-0'>
            <User className='w-3.5 h-3.5 text-neutral-400' />
          </div>
          <div className='min-w-0'>
            <h3 className='flex items-center gap-1.5 truncate text-[15px] font-medium text-neutral-100'>
              <span className='font-mono truncate'>{displayName}</span>
              {developer.verified && (
                <BadgeCheck className='h-3.5 w-3.5 flex-shrink-0 text-emerald-400' />
              )}
            </h3>
            <p className='text-[12.5px] text-neutral-500 font-normal'>
              Latest: {developer.latestApp}
            </p>
          </div>
        </div>
        <div className='flex items-center gap-3 flex-shrink-0 ml-4'>
          <div className='flex items-center gap-1 text-[12.5px] text-neutral-500'>
            <Package className='w-3 h-3' />
            {developer.appCount}
          </div>
          <ArrowUpRight className='w-3.5 h-3.5 text-neutral-600 group-hover:text-brand-600 transition-all' />
        </div>
      </div>
    </Link>
  );
}
