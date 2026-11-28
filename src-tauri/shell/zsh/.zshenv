# Brisa: a temporary ZDOTDIR. Loads your .zshenv and lets zsh go on reading Brisa's files,
# which in turn load yours.
__brisa_zdotdir=$ZDOTDIR
ZDOTDIR=${BRISA_USER_ZDOTDIR:-$HOME}
[[ -f $ZDOTDIR/.zshenv ]] && source $ZDOTDIR/.zshenv
BRISA_USER_ZDOTDIR=$ZDOTDIR
ZDOTDIR=$__brisa_zdotdir
