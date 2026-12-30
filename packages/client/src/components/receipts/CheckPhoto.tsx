import { useEffect, useState } from 'react';
import Button from '../Button';
import InlineNotification from '../InlineNotification';
import ResponsiveModal from '../ResponsiveModal';
import { checkPhoto, type Shot } from './photos';
import { ShotImage } from './SectionReview';

export default function CheckPhoto({ file, section, use, retake }: { file: File; section?: number; use: (shot: Shot) => void; retake: () => void }) {
  const [shot, setShot] = useState<Shot | null>(null);
  useEffect(() => {
    let active = true;
    void checkPhoto(file).then(result => { if (active) setShot(result); });
    return () => { active = false; };
  }, [file]);
  const warned = !!shot?.warnings.length;
  return <ResponsiveModal isOpen title={section ? `Section ${section}` : 'Is it readable?'} description={section ? 'Check this section before the next one.' : 'Check the photo before Ledger reads it.'} onClose={retake} footer={<div className="grid grid-cols-2 gap-2">
    <Button variant={warned ? 'primary' : 'outline'} onClick={retake}>Retake</Button>
    <Button disabled={!shot} variant={warned ? 'outline' : 'primary'} onClick={() => shot && use(shot)}>{warned ? 'Use anyway' : section ? 'Use section' : 'Use photo'}</Button>
  </div>}>
    {shot ? <div className="grid gap-3"><ShotImage shot={shot} label="Photo to check" className="h-[min(36dvh,22rem)] w-full bg-surface-2 object-contain rounded-md"/>
      {warned ? shot.warnings.map(msg => <InlineNotification key={msg} type="warning" message={msg}/>) : <InlineNotification type="success" message={<span className="text-content">Sharp and bright enough</span>}/>}
      <p className="text-sm text-content-2"><strong>You check:</strong> {section ? section === 1 ? 'the store name is at the top.' : 'the last two lines repeat at the top.' : 'store name at the top, TOTAL at the bottom.'}</p>
    </div> : <p role="status">Checking photo…</p>}
  </ResponsiveModal>;
}
