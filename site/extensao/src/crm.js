// Tudo o que a extensão usa do próprio CRM (mesmos componentes, mesmo login, mesmo visual).
// "crm-index" e "crm-react" viram os arquivos publicados na hora do build (ver build.mjs).
import { r as React } from 'crm-react';
import {
  B as Button, F as Field, I as Input, Q as Card, S as Select, T as Textarea,
  a as useToast, c as Modal, d as cn, g as Switch, s as supabase, u as useOrg,
  ArvPageHeader as PageHeader, ArvCardHeader as CardHeader, ArvBadge as Badge,
} from 'crm-index';

export const h = React.createElement;
export const Fragment = React.Fragment;
export const { useState, useEffect, useMemo, useCallback, useRef } = React;
export { React, Button, Field, Input, Card, Select, Textarea, useToast, Modal, cn, Switch, useOrg, PageHeader, CardHeader, Badge };
export const sb = supabase;
