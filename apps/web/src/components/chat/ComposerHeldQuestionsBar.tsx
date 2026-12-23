import { MessageCircleQuestionIcon } from "lucide-react";
import { part, plural, useGT } from "gt-react";

import { ComposerBanner } from "./ComposerBanner";

/** Stands in for the question card while the user is still writing their own message. */
export function ComposerHeldQuestionsBar({
  count,
  onOpen,
}: {
  count: number;
  onOpen: (options: { readonly fromKeyboard: boolean }) => void;
}) {
  const gt = useGT();
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root variant="info">
        <ComposerBanner.Row
          render={<button type="button" />}
          data-held-questions-bar="true"
          className="py-1.5 pointer-coarse:min-h-11"
          // Keeps focus and the phone keyboard where they are, so the bar does not move mid-tap.
          onPointerDown={(event) => event.preventDefault()}
          onClick={(event) => onOpen({ fromKeyboard: event.detail === 0 })}
        >
          <ComposerBanner.Icon>
            <MessageCircleQuestionIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span className="min-w-0 truncate text-foreground">
              {gt`${plural(
                { count },
                {
                  one: part`Agent asked ${{ count }} question · Open`,
                  other: part`Agent asked ${{ count }} questions · Open`,
                },
              )}`}
            </span>
          </ComposerBanner.Content>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
