import { styled } from '@mui/material/styles';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';

// Portal controls stay outside the frame, including buttons in portalled dialogs.
export const AssistantButton = styled(Button)(({ theme }) => {
  const dark = theme.palette.mode === 'dark';
  const ink = dark ? '#f4f4f4' : '#202020';
  const surface = dark ? '#191919' : '#fff';
  return {
    minWidth: 0,
    minHeight: 36,
    padding: '6px 12px',
    borderRadius: 8,
    fontSize: 13,
    fontWeight: 550,
    lineHeight: '20px',
    letterSpacing: 0,
    textTransform: 'none',
    gap: 6,
    color: ink,
    backgroundColor: 'transparent',
    borderColor: theme.palette.divider,
    boxShadow: 'none',
    '&:hover': { backgroundColor: theme.palette.action.hover, borderColor: theme.palette.divider },
    '&.MuiButton-contained:not(.Mui-disabled)': {
      color: surface,
      backgroundColor: ink,
      boxShadow: '0 1px 2px #0002, inset 0 0 0 1px #0001',
      '&:hover': { backgroundColor: dark ? '#ddd' : '#383838' },
    },
    '&.Mui-focusVisible': { outline: `2px solid ${theme.palette.primary.main}`, outlineOffset: 2 },
    [theme.breakpoints.down('sm')]: { minHeight: 44 },
  };
});

export const AssistantPanel = styled(Paper)(({ theme }) => ({
  padding: '12px',
  color: theme.palette.mode === 'dark' ? '#f4f4f4' : '#202020',
  backgroundColor: theme.palette.mode === 'dark' ? '#1d1d1d' : '#fff',
  border: `1px solid ${theme.palette.divider}`,
  borderRadius: 14,
  boxShadow: '0 1px 3px #0001, 0 4px 18px #0001',
  overflowWrap: 'anywhere',
  '&:focus': { outline: 'none' },
  '&:focus-visible': { outline: `2px solid ${theme.palette.primary.main}`, outlineOffset: -2 },
  '& .MuiTypography-subtitle2': { fontWeight: 600, fontSize: 14 },
  '& .MuiTypography-body2': { fontSize: 13 },
}));
