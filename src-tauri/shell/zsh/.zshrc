# Brisa: loads your .zshrc, puts ZDOTDIR back (your .zlogin and the rest are read from there)
# and adds the folder report (OSC 7) at every prompt.
ZDOTDIR=$BRISA_USER_ZDOTDIR
unset BRISA_USER_ZDOTDIR __brisa_zdotdir
[[ -f $ZDOTDIR/.zshrc ]] && source $ZDOTDIR/.zshrc
__brisa_osc7() { printf '\033]7;file://%s%s\007' "${HOST:-localhost}" "$PWD" }
autoload -Uz add-zsh-hook
add-zsh-hook precmd __brisa_osc7
