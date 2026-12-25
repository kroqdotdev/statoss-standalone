import { CopyButton } from "@/components/app/CopyButton";
import type { LogRecipe } from "@/lib/log-recipes";

/**
 * The ways logs come in, one section each: a heading, a line, and each
 * snippet with a button that copies it. The docs show them with
 * placeholders, an app's Logs tab with its key.
 */
export function LogRecipes({
  recipes,
  className = "space-y-9",
}: {
  recipes: LogRecipe[];
  /** The list's own spacing; the docs' prose spaces its headings itself. */
  className?: string;
}) {
  return (
    <div className={className}>
      {recipes.map((recipe) => (
        <section key={recipe.id} aria-labelledby={recipe.id}>
          <h2
            id={recipe.id}
            className="scroll-mt-24 text-[16px] leading-6 font-medium"
          >
            {recipe.title}
          </h2>
          {recipe.note && (
            <p className="text-muted mt-1 text-[14px] leading-snug">
              {recipe.note}
            </p>
          )}
          {recipe.blocks.map((block, i) => (
            <div key={i} className="mt-3">
              <div className="flex items-end justify-between gap-3">
                <p className="text-muted text-[13px]">{block.label ?? ""}</p>
                <CopyButton
                  text={block.code}
                  name={`Copy ${recipe.title}${block.label ? `, ${block.label}` : recipe.blocks.length > 1 ? `, ${i + 1}` : ""}`}
                />
              </div>
              <pre className="bg-bg-sunken mt-2 overflow-x-auto rounded-md px-4 py-3 font-mono text-[13px] leading-relaxed">
                <code>{block.code}</code>
              </pre>
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}
