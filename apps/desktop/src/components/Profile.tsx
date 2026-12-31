// Your own name and picture in Brimtail. Only for you: agents never see them and still say "the user".
import { useEffect, useRef, useState } from "react";
import { useAction, useApp } from "../lib/hooks";
import { Button, Field, Input, Modal, cn } from "./ui";

export function useMe() {
  const p = useApp().settings?.profile;
  return { name: p?.name || "You", picture: p?.picture || "" };
}

export function MyPicture({ className, name, picture }: { className?: string; name: string; picture: string }) {
  if (picture) return <img src={picture} alt="" className={cn("h-8 w-8 shrink-0 rounded-full object-cover", className)} />;
  return <span className={cn("grid h-8 w-8 shrink-0 place-items-center rounded-full bg-accent text-[13px] font-semibold text-white", className)}>{[...name][0]?.toUpperCase()}</span>;
}

/** The middle of the picture, as a small square (it's kept with your settings). */
async function small(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const c = document.createElement("canvas");
    c.width = c.height = 128;
    const x = c.getContext("2d")!;
    x.imageSmoothingQuality = "high";
    x.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 128, 128);
    return c.toDataURL("image/webp", 0.9);
  } catch {
    throw new Error("That file isn't a picture Brimtail can open. Choose a PNG or JPG.");
  } finally {
    URL.revokeObjectURL(url);
  }
}

type Me = { name: string; picture: string };

export function ProfileFields({ f, setF, hint }: { f: Me; setF: (f: Me) => void; hint: string }) {
  const act = useAction();
  const file = useRef<HTMLInputElement>(null);
  return (
    <>
      <div className="flex items-center gap-4">
        <MyPicture className="h-16 w-16 text-2xl" name={f.name.trim() || "You"} picture={f.picture} />
        <div className="space-x-1.5">
          <Button size="sm" onClick={() => file.current?.click()}>Choose a picture</Button>
          {f.picture && <Button size="sm" variant="ghost" onClick={() => setF({ ...f, picture: "" })}>Remove</Button>}
          <input
            ref={file}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const pic = e.target.files?.[0];
              e.target.value = "";
              if (pic) act(async () => setF({ ...f, picture: await small(pic) }));
            }}
          />
        </div>
      </div>
      <Field label="Your name" hint={hint}>
        <Input value={f.name} maxLength={40} placeholder="You" onChange={(e) => setF({ ...f, name: e.target.value })} />
      </Field>
    </>
  );
}

export function ProfileForm({ onSaved }: { onSaved?: () => void }) {
  const { settings, updateSettings } = useApp();
  const act = useAction();
  const saved = settings?.profile ?? { name: "", picture: "" };
  const [f, setF] = useState(saved);
  useEffect(() => setF(saved), [saved.name, saved.picture]);
  const dirty = f.name.trim() !== saved.name || f.picture !== saved.picture;
  return (
    <div className="space-y-3">
      <ProfileFields f={f} setF={setF} hint="Shown to you in Agent Chat. The agents don't see it: they still call you the user." />
      <Button size="sm" variant="primary" disabled={!dirty} onClick={() => act(async () => (await updateSettings({ profile: { ...f, name: f.name.trim() } }), true), "Profile saved").then((ok) => ok && onSaved?.())}>Save</Button>
    </div>
  );
}

export const ProfileModal = ({ open, onClose }: { open: boolean; onClose: () => void }) => (
  <Modal open={open} onClose={onClose} title="Your profile"><ProfileForm onSaved={onClose} /></Modal>
);
